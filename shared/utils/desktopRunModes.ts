/**
 * Which session modes a desktop-run session (a cloud session whose turns run
 * in the owner's desktop app) may switch to. The server's mode guard and the
 * web and mobile pickers all read this, so a mode the picker offers is one the
 * server accepts.
 *
 * Open: modes where every turn is still typed by the owner (chat and its ship
 * levels, Epic mode while planning, Skill Builder, and Consult, which is what
 * ask mode turns into). Closed: modes
 * that need turns the Hub starts (Orchestrate, Epic mode with planning off)
 * and modes the machine cannot run yet.
 */
import { isDesktopRunSession, type DesktopRunSessionFields } from './desktopRunSession.js';

export const DESKTOP_RUN_OPEN_MODES = ['chat', 'scoping', 'skill-builder', 'consult'] as const;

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

/** Shown when Epic mode would turn planning off, which makes the chat the epic's manager. */
export const DESKTOP_RUN_EPIC_START_REFUSAL = notYet('Starting the epic from Epic mode');

/** Shown when the desktop app connected for the session is too old to run a read-only turn. */
export const DESKTOP_RUN_UPDATE_APP_REFUSAL =
  'Update the Agent Hub desktop app on this machine to use this mode: the installed version cannot run read-only turns.';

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
  if (!isDesktopRunSession(session) || SHIP_LEVELS.has(optionValue)) return null;
  return desktopRunModeRefusal(optionValue);
}

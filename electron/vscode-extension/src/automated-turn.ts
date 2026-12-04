/**
 * Status bar item for an automated turn running on this session on this
 * computer (a poller, the epic manager, a review). Clicking it stops the
 * turn, the same as Stop in the desktop app's tray menu.
 */
import type { AutomatedTurnState } from '../../code-mode-editor-protocol.js';

export const STOP_AUTOMATED_TURN_COMMAND = 'agentHub.stopAutomatedTurn';

function elapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'just started';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** Text and tooltip for the item; null hides it. */
export function automatedTurnStatus(
  state: AutomatedTurnState | null,
  now: number,
): { text: string; tooltip: string } | null {
  if (!state) return null;
  const source = state.source.replace(/\$\(/g, '$​(');
  if (state.stopping) {
    return {
      text: `$(loading~spin) ${source} stopping`,
      tooltip: `Agent Hub: stopping the automated turn (${source}).`,
    };
  }
  return {
    text: `$(robot) ${source} running`,
    tooltip: `Agent Hub: an automated turn (${source}) is running on this session, ${elapsed(now - state.startedAt)}. Click to stop it.`,
  };
}

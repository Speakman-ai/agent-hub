import { automatedTurnSourceLabel, type AutomatedTurn } from './automated-turns.js';
import type { CodeViewSessionRef } from './code-view-host.js';

/** Called only after the main-page and Hub authorization gates; never needs an editor loaded. */
export function codeViewAutomation(
  ref: CodeViewSessionRef,
  stop: boolean,
  turns: AutomatedTurn[],
  stopTurn: (hubUrl: string, turnId: string) => boolean,
) {
  const turn = turns.find(
    (t) =>
      new URL(t.hubUrl).origin === new URL(ref.hubUrl).origin &&
      t.remoteProjectId === ref.projectId &&
      t.sessionId === ref.sessionId,
  );
  if (stop && turn && !stopTurn(turn.hubUrl, turn.turnId))
    return { ok: false as const, error: 'Could not stop the automated turn.' };
  return {
    ok: true as const,
    state: turn
      ? { source: automatedTurnSourceLabel(turn.source), stopping: turn.stopping || stop }
      : null,
  };
}

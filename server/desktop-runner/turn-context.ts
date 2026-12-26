/**
 * Per-session state the local server keeps for desktop-run turns.
 *
 * A desktop-run session lives on a cloud Hub, which builds its system prompt
 * (agent config, CLAUDE.md, skills). The local server runs the turn through
 * the normal chat path but must spawn the CLI with that prompt, not one built
 * from local files. The prompt is held here, keyed by session id, so ReAct
 * continuations of the same turn keep using it. Only the desktop runner host
 * writes it.
 *
 * The broadcast tap lets the host follow a session's events without going
 * through a WebSocket client.
 */

import type {
  DesktopTurnAccess,
  TurnRulesContext,
} from '../../shared/utils/desktopRunnerProtocol.js';

const hubPrompts = new Map<string, string>();
// The Hub session's mode for the running turn. The local row does not carry
// it, so every CLI message of the turn (ReAct follow-ups too) is tagged from
// here. Held and cleared with the prompt.
const hubModes = new Map<string, string>();
// The Hub session's Finalize automation level, held with the mode. Absent when
// the Hub is too old to send it; the local row's level is not the session's.
const hubLevels = new Map<string, string>();
// The Hub's inputs for this turn's rules (owner's personal rules, card text),
// when it left the rules for this machine to resolve against its checkout.
const hubRules = new Map<string, TurnRulesContext>();
// The workspace access the Hub derived from the session's mode for the
// running turn. Held with the prompt so ReAct continuations of the same turn
// keep it, and cleared with it so a mode change applies from the next turn.
const hubAccess = new Map<string, DesktopTurnAccess>();
// Local sessions a cloud Hub has run turns in. Their id is the cloud session
// id, so the Hub gateway may forward it on agent board calls (see hub-gateway.ts).
const cloudRunSessions = new Set<string>();

export function setDesktopRunnerSystemPrompt(
  sessionId: string,
  prompt: string,
  access: DesktopTurnAccess | null = null,
  opts: {
    sessionMode?: string | null;
    finalizeAutomation?: string | null;
    rules?: TurnRulesContext | null;
  } = {},
): void {
  hubPrompts.set(sessionId, prompt);
  if (opts.rules) hubRules.set(sessionId, opts.rules);
  else hubRules.delete(sessionId);
  if (opts.sessionMode) hubModes.set(sessionId, opts.sessionMode);
  else hubModes.delete(sessionId);
  if (opts.finalizeAutomation) hubLevels.set(sessionId, opts.finalizeAutomation);
  else hubLevels.delete(sessionId);
  if (access) hubAccess.set(sessionId, { ...access });
  else hubAccess.delete(sessionId);
  cloudRunSessions.add(sessionId);
}

/** The running desktop-run turn's access from its Hub, or undefined (derive it locally). */
export function desktopRunnerTurnAccessFor(sessionId: string): DesktopTurnAccess | undefined {
  return hubAccess.get(sessionId);
}

/** True when `sessionId` is a cloud session id this desktop app has run turns for. */
export function isCloudRunLocalSession(sessionId: string): boolean {
  return cloudRunSessions.has(sessionId);
}

export function desktopRunnerSystemPromptFor(sessionId: string): string | undefined {
  return hubPrompts.get(sessionId);
}

/** The Hub session's mode for the running turn, when the Hub sent it. */
export function desktopRunnerSessionModeFor(sessionId: string): string | undefined {
  return hubModes.get(sessionId);
}

/** The Hub session's Finalize automation level for the running turn, when the Hub sent it. */
export function desktopRunnerFinalizeAutomationFor(sessionId: string): string | undefined {
  return hubLevels.get(sessionId);
}

export function clearDesktopRunnerSystemPrompt(sessionId: string): void {
  hubPrompts.delete(sessionId);
  hubModes.delete(sessionId);
  hubLevels.delete(sessionId);
  hubAccess.delete(sessionId);
  hubRules.delete(sessionId);
}

/** The Hub's rule inputs for the running desktop-run turn, when it sent them. */
export function desktopRunnerRulesFor(sessionId: string): TurnRulesContext | undefined {
  return hubRules.get(sessionId);
}

// The worktree a desktop-run session works in. The local session row keeps
// no `worktree_path`: that would turn on the Hub-worktree rules (branch guard,
// Finalize) a desktop-run session must not have. Turns, the terminal and
// background shells read the folder from here instead of the linked folder.
const runnerWorktrees = new Map<string, string>();

export function setDesktopRunnerWorktree(sessionId: string, worktreePath: string | null): void {
  if (worktreePath) runnerWorktrees.set(sessionId, worktreePath);
  else runnerWorktrees.delete(sessionId);
}

export function desktopRunnerWorktreeFor(sessionId: string): string | null {
  return runnerWorktrees.get(sessionId) ?? null;
}

type Tap = (data: Record<string, unknown>) => void;
const taps = new Set<Tap>();

export function addBroadcastTap(tap: Tap): () => void {
  taps.add(tap);
  return () => {
    taps.delete(tap);
  };
}

/** Called from the server's broadcast. A throwing tap never breaks the broadcast. */
export function emitBroadcastTap(data: Record<string, unknown>): void {
  for (const tap of taps) {
    try {
      tap(data);
    } catch {
      /* the tap owner logs its own failures */
    }
  }
}

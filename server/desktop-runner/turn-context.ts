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

const hubPrompts = new Map<string, string>();
// Local sessions a cloud Hub has run turns in. Their id is the cloud session
// id, so the board/wiki proxy may forward it (see remote-board-link.ts).
const cloudRunSessions = new Set<string>();

export function setDesktopRunnerSystemPrompt(sessionId: string, prompt: string): void {
  hubPrompts.set(sessionId, prompt);
  cloudRunSessions.add(sessionId);
}

/** True when `sessionId` is a cloud session id this desktop app has run turns for. */
export function isCloudRunLocalSession(sessionId: string): boolean {
  return cloudRunSessions.has(sessionId);
}

export function desktopRunnerSystemPromptFor(sessionId: string): string | undefined {
  return hubPrompts.get(sessionId);
}

export function clearDesktopRunnerSystemPrompt(sessionId: string): void {
  hubPrompts.delete(sessionId);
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

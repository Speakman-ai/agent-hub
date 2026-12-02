/**
 * Local-to-cloud handoff: the cloud side of "Finalize" on a desktop session.
 *
 * The desktop app pushes its branch to this Hub, then asks for a session on
 * the linked project that checks the branch out and runs Finalize. This module
 * holds what the route needs beyond validation: importing the local transcript
 * as read-only context, the banner the fix loop reads, and the background
 * setup (clone onto the pushed branch, then start Finalize).
 */
import { v4 as uuidv4 } from 'uuid';
import type { MessageRow, RouteDeps, SessionRow, Stmts } from './types.js';
import { sessionWorktreeIoFor } from './session-worktree-io.js';
import { ensureKanbanCardForSession } from './finalize/ensure-kanban-card.js';
import { startFinalizeRunBackground } from './finalize/trigger-run.js';
import { updateHandoffStatus } from './session-handoffs-store.js';
import { HANDOFF_IMPORTED_KEY } from './session-handoff-messages.js';

export { HANDOFF_IMPORTED_KEY, isHandoffImportedMessage } from './session-handoff-messages.js';

export const HANDOFF_TRANSCRIPT_MAX_MESSAGES = 2000;
export const HANDOFF_TRANSCRIPT_MAX_BYTES = 5 * 1024 * 1024;
export const HANDOFF_SUMMARY_MAX_CHARS = 20_000;

export interface HandoffTranscriptMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  created_at?: string | null;
}

export function transcriptBytes(messages: readonly HandoffTranscriptMessage[]): number {
  let total = 0;
  for (const m of messages) total += Buffer.byteLength(m.content, 'utf8');
  return total;
}

function toSqliteTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * SQLite `datetime('now')`-shaped timestamps for the imported rows: the
 * client's own times when they parse, never in the future, and never going
 * backwards, so the created_at order and the insert order agree.
 */
export function importedTimestamps(
  messages: readonly HandoffTranscriptMessage[],
  nowMs: number,
): string[] {
  const out: string[] = [];
  let floor = 0;
  for (const m of messages) {
    const parsed = m.created_at ? Date.parse(m.created_at) : NaN;
    let ms = Number.isFinite(parsed) ? parsed : nowMs;
    if (ms > nowMs) ms = nowMs;
    if (ms < floor) ms = floor;
    floor = ms;
    out.push(toSqliteTimestamp(ms));
  }
  return out;
}

const DIGEST_SNIPPET_CHARS = 600;

function snippet(text: string, max = DIGEST_SNIPPET_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Summary built from the transcript when the client sent none. */
export function buildHandoffDigest(messages: readonly HandoffTranscriptMessage[]): string {
  const userAsks = messages.filter((m) => m.role === 'user' && m.content.trim());
  const lastAssistant = [...messages]
    .reverse()
    .find((m) => m.role === 'assistant' && m.content.trim());
  const lines: string[] = [];
  if (userAsks.length > 0) {
    lines.push('What the user asked for:');
    for (const m of userAsks.slice(-5)) lines.push(`- ${snippet(m.content, 300)}`);
  }
  if (lastAssistant) {
    lines.push('', "The agent's last reply:", snippet(lastAssistant.content));
  }
  return lines.join('\n').trim();
}

export function buildHandoffBanner(args: {
  sourceHost: string | null;
  branch: string;
  headSha: string;
  baseBranch: string;
  summary: string;
  importedCount: number;
}): string {
  const from = args.sourceHost ? `a local session on ${args.sourceHost}` : 'a local session';
  const lines = [
    `**Handed off from ${from}.**`,
    '',
    `Branch \`${args.branch}\` at \`${args.headSha.slice(0, 12)}\`, targeting \`${args.baseBranch}\`. ` +
      'The work was done locally and pushed; this session runs Finalize on it ' +
      '(rebase, review, checks, and fixes when they fail).',
  ];
  if (args.importedCount > 0) {
    lines.push(
      '',
      `The ${args.importedCount} messages above are the local transcript, kept for reference.`,
    );
  }
  if (args.summary.trim()) {
    lines.push('', '**Summary of the local work**', '', args.summary.trim());
  }
  return lines.join('\n');
}

function postSystemMessage(
  deps: Pick<RouteDeps, 'stmts' | 'broadcast'>,
  sessionId: string,
  body: string,
): void {
  const id = uuidv4();
  deps.stmts.addMessage.run(
    id,
    sessionId,
    'system',
    body,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );
  deps.stmts.touchSession.run(sessionId);
  const row = deps.stmts.getMessageById.get(id) as MessageRow | undefined;
  if (row) deps.broadcast({ type: 'message', sessionId, message: row });
}

/**
 * Write the local transcript and the handoff banner into a new session. Runs
 * inside the caller's transaction, so a session never exists half-imported.
 */
export function importHandoffTranscript(
  stmts: Stmts,
  args: {
    sessionId: string;
    messages: readonly HandoffTranscriptMessage[];
    banner: string;
    sourceHost: string | null;
    nowMs: number;
  },
): void {
  const stamps = importedTimestamps(args.messages, args.nowMs);
  args.messages.forEach((m, i) => {
    const metadata = JSON.stringify({
      [HANDOFF_IMPORTED_KEY]: true,
      handoffSourceHost: args.sourceHost,
    });
    stmts.addMessageWithCreatedAt.run(
      uuidv4(),
      args.sessionId,
      m.role,
      m.content,
      null,
      null,
      null,
      metadata,
      null,
      null,
      null,
      stamps[i],
    );
  });
  stmts.addMessageWithCreatedAt.run(
    uuidv4(),
    args.sessionId,
    'system',
    args.banner,
    null,
    null,
    null,
    JSON.stringify({ handoffBanner: true }),
    null,
    null,
    null,
    toSqliteTimestamp(args.nowMs),
  );
  stmts.touchSession.run(args.sessionId);
}

type StartFinalize = typeof startFinalizeRunBackground;

export interface HandoffSetupArgs {
  handoffId: string;
  sessionId: string;
  branch: string;
  /** The commit the handoff accepted; Finalize must run on exactly this. */
  headSha: string;
  userId: string;
}

const setupPromises = new Map<string, Promise<void>>();

/** Resolves when the background setup for `handoffId` settles (tests, retries). */
export function awaitHandoffSetup(handoffId: string): Promise<void> {
  return setupPromises.get(handoffId) ?? Promise.resolve();
}

export function handoffSetupInFlight(handoffId: string): boolean {
  return setupPromises.has(handoffId);
}

/**
 * Clone the session onto the pushed branch, then start Finalize. Runs after
 * the HTTP response: a first clone (plus dependency install) can take minutes.
 * Failures land on the handoff row and as a system message in the session.
 */
export function startHandoffSetup(
  deps: RouteDeps,
  args: HandoffSetupArgs,
  startFinalize: StartFinalize = startFinalizeRunBackground,
): Promise<void> {
  const existing = setupPromises.get(args.handoffId);
  if (existing) return existing;
  const run = runHandoffSetup(deps, args, startFinalize).finally(() => {
    setupPromises.delete(args.handoffId);
  });
  setupPromises.set(args.handoffId, run);
  return run;
}

async function runHandoffSetup(
  deps: RouteDeps,
  args: HandoffSetupArgs,
  startFinalize: StartFinalize,
): Promise<void> {
  const { stmts } = deps;
  try {
    if (!deps.provisionSessionWorkspace) {
      throw new Error('Workspace provisioning is not available on this Hub.');
    }
    await deps.provisionSessionWorkspace(args.sessionId);
    const session = stmts.getSession.get(args.sessionId) as SessionRow | undefined;
    if (!session?.worktree_path) {
      throw new Error('The session worktree could not be created.');
    }
    if (session.worktree_branch !== args.branch) {
      throw new Error(
        `The session worktree is on "${session.worktree_branch ?? 'no branch'}" instead of the pushed branch "${args.branch}".`,
      );
    }
    // The branch can move between the request and the clone. Finalize may
    // auto-merge, so it must run on the commit the handoff accepted.
    const io = await sessionWorktreeIoFor(session.id, session.worktree_path);
    const head = await io.git(['rev-parse', 'HEAD'], { timeoutMs: 30_000 });
    const checkedOut = head.exitCode === 0 ? head.stdout.trim() : '';
    if (checkedOut !== args.headSha) {
      throw new Error(
        `The session checked out ${checkedOut.slice(0, 12) || 'no commit'} but the handoff was for ${args.headSha.slice(0, 12)}. The branch moved after the handoff; push again and hand off the new commit.`,
      );
    }
    const found = deps.findAgent(session.agent_id);
    if (!found) throw new Error('The session agent no longer exists.');
    const { card } = ensureKanbanCardForSession(
      { stmts, broadcast: deps.broadcast, findAgent: deps.findAgent },
      { projectId: found.project.id, session, createdBy: args.userId },
    );
    const started = await startFinalize(deps, {
      project: found.project,
      card,
      session,
      triggerSource: 'ui_button',
      triggeredByUserId: args.userId,
      allowPushedHead: true,
    });
    if (started.ok) {
      updateHandoffStatus(args.handoffId, {
        status: 'finalize_started',
        finalizeRunId: started.runId || null,
      });
      return;
    }
    // Checks already passed for this head: the run is parked, not failed.
    if (started.error === 'ready_to_push' && started.runId) {
      updateHandoffStatus(args.handoffId, {
        status: 'finalize_started',
        finalizeRunId: started.runId,
      });
      return;
    }
    throw new Error(started.message ?? started.error);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[handoff] setup failed handoff=${args.handoffId}: ${message}`);
    updateHandoffStatus(args.handoffId, { status: 'failed', error: message });
    try {
      postSystemMessage(deps, args.sessionId, `Handoff could not start Finalize: ${message}`);
    } catch {
      /* the row already records the failure */
    }
  }
}

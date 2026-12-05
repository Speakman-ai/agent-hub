/**
 * What a pull request's author agent was asked to do: the session whose
 * worktree branch is the PR head, and the first prompt it received.
 * Reviewers read this next to the diff so they can judge the change against
 * its request instead of guessing.
 */
import type { AgentLookup, MessageRow, SessionRow, Stmts } from './types.js';

/** Prompts longer than this are cut; the transcript has the full text. */
export const INTENT_PROMPT_MAX_CHARS = 8000;

export interface PullIntent {
  sessionId: string;
  sessionName: string;
  agentId: string;
  agentName: string | null;
  createdAt: string;
  /** False when the caller can't read the session; prompt fields are then null. */
  promptVisible: boolean;
  prompt: string | null;
  promptTruncated: boolean;
  promptAt: string | null;
  /** User messages after the first one (follow-up direction during the session). */
  followUpCount: number;
}

type IntentStmts = Pick<
  Stmts,
  'getSessionIdsByWorktreeBranch' | 'getSession' | 'getFirstUserMessage' | 'countUserMessages'
>;

export interface PullIntentDeps {
  stmts: IntentStmts;
  findAgent: (agentId: string) => AgentLookup | null;
}

/**
 * The session that authored the PR branch. Resolve-PR sessions check out the
 * same head branch to push fixes, so they are skipped; the author is the
 * remaining session. Null when none or more than one session in the project
 * owns the branch.
 */
export function originatingSessionForBranch(
  deps: PullIntentDeps,
  projectId: string,
  headBranch: string,
): SessionRow | null {
  if (!headBranch) return null;
  const rows = deps.stmts.getSessionIdsByWorktreeBranch.all(headBranch) as Array<{ id: string }>;
  const authors: SessionRow[] = [];
  for (const { id } of rows) {
    const session = deps.stmts.getSession.get(id) as SessionRow | undefined;
    if (!session || session.resolve_pr_head_branch) continue;
    if (deps.findAgent(session.agent_id)?.project?.id !== projectId) continue;
    authors.push(session);
  }
  return authors.length === 1 ? authors[0] : null;
}

export function buildPullIntent(
  deps: PullIntentDeps,
  session: SessionRow,
  canReadSession: boolean,
): PullIntent {
  const agentName = deps.findAgent(session.agent_id)?.agent?.name ?? null;
  const base: PullIntent = {
    sessionId: session.id,
    sessionName: session.name,
    agentId: session.agent_id,
    agentName,
    createdAt: session.created_at,
    promptVisible: canReadSession,
    prompt: null,
    promptTruncated: false,
    promptAt: null,
    followUpCount: 0,
  };
  if (!canReadSession) return base;

  const first = deps.stmts.getFirstUserMessage.get(session.id) as MessageRow | undefined;
  const count =
    (deps.stmts.countUserMessages.get(session.id) as { count: number } | undefined)?.count ?? 0;
  const text = first?.content ?? null;
  return {
    ...base,
    prompt: text === null ? null : text.slice(0, INTENT_PROMPT_MAX_CHARS),
    promptTruncated: text !== null && text.length > INTENT_PROMPT_MAX_CHARS,
    promptAt: first?.created_at ?? null,
    followUpCount: Math.max(0, count - 1),
  };
}

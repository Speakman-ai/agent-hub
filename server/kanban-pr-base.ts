/**
 * Shared PR base branch parsing and epic/card resolution for worktree sync
 * and `gh pr create --base`.
 */

import type { KanbanCardRow, KanbanEpicRow, SessionRow, Stmts } from './types.js';

const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

/** Reject values that would break `gh` argv or confuse git. */
export function parsePrBaseBranchInput(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw == null || String(raw).trim() === '') {
    return { ok: true, value: null };
  }
  const trimmed = String(raw).trim();
  if (!SAFE_BRANCH_RE.test(trimmed)) {
    return {
      ok: false,
      error:
        'Invalid pr_base_branch: must contain only letters, digits, dots, dashes, underscores, and slashes',
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Effective base branch for worktree / auto-PR: card override wins, else the
 * linked epic's default (when the card belongs to an epic).
 */
export function effectivePrBaseBranch(
  card: Pick<KanbanCardRow, 'pr_base_branch' | 'epic_id'> | null | undefined,
  epic: Pick<KanbanEpicRow, 'pr_base_branch'> | null | undefined,
): string | null {
  const fromCard = card?.pr_base_branch?.trim();
  if (fromCard) return fromCard;
  const fromEpic = epic?.pr_base_branch?.trim();
  if (fromEpic) return fromEpic;
  return null;
}

/**
 * Effective base branch for a session: the session's own target (set from the
 * Branch picker) wins, then the card override, then the card's epic.
 */
export function effectiveSessionPrBaseBranch(
  session: Pick<SessionRow, 'pr_base_branch'> | null | undefined,
  card: Pick<KanbanCardRow, 'pr_base_branch' | 'epic_id'> | null | undefined,
  epic: Pick<KanbanEpicRow, 'pr_base_branch'> | null | undefined,
): string | null {
  const fromSession = session?.pr_base_branch?.trim();
  if (fromSession) return fromSession;
  return effectivePrBaseBranch(card, epic);
}

/**
 * {@link effectiveSessionPrBaseBranch} looked up from the store: the session's
 * card is the one it works on, and that card's epic. Null when nothing names a
 * base or the lookup fails.
 */
export function resolveSessionPrBaseBranch(
  stmts: Pick<Stmts, 'getKanbanCardBySession' | 'getKanbanEpic'>,
  session: Pick<SessionRow, 'id' | 'pr_base_branch'>,
): string | null {
  try {
    const card = stmts.getKanbanCardBySession.get(session.id) as KanbanCardRow | undefined;
    const epic = card?.epic_id
      ? (stmts.getKanbanEpic.get(card.epic_id) as KanbanEpicRow | undefined)
      : undefined;
    const base = effectiveSessionPrBaseBranch(session, card, epic);
    return base && parsePrBaseBranchInput(base).ok ? base : null;
  } catch {
    return null;
  }
}

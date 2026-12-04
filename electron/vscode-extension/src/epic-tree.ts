/**
 * Pure helpers for the Epic view: the rows built from the epic progress main
 * pushes (see EpicProgress in code-mode-editor-protocol.ts) and the text each
 * row shows. No vscode import, so it runs in plain tests.
 */
import type {
  EpicCardState,
  EpicProgress,
  EpicProgressCard,
  EpicProgressPhase,
} from '../../code-mode-editor-protocol.js';

export interface EpicRowNode {
  kind: 'epic';
  epic: NonNullable<EpicProgress['epic']>;
  done: number;
  total: number;
}

export interface PhaseNode {
  kind: 'phase';
  /** Null for the cards of the epic that are in no phase. */
  phase: EpicProgressPhase | null;
  cards: CardNode[];
  done: number;
  total: number;
  /** Every card is done (or cancelled): the row starts collapsed. */
  finished: boolean;
}

export interface ColumnNode {
  kind: 'column';
  column: string;
  cards: CardNode[];
}

export interface CardNode {
  kind: 'card';
  card: EpicProgressCard;
}

export type EpicNode = EpicRowNode | PhaseNode | ColumnNode | CardNode;

/** Cancelled cards are dropped work: they count neither as done nor as left. */
function counts(cards: EpicProgressCard[]): { done: number; total: number } {
  const live = cards.filter((c) => c.state !== 'cancelled');
  return { done: live.filter((c) => c.state === 'done').length, total: live.length };
}

/**
 * Top-level rows. With an epic: the epic, then one row per phase in saved
 * order holding its cards, then the cards in no phase. Without: one row per
 * column (in the order the cards came) holding the owner's cards.
 */
export function buildEpicTree(state: EpicProgress | null): EpicNode[] {
  if (!state || !state.loaded) return [];
  const toNode = (card: EpicProgressCard): CardNode => ({ kind: 'card', card });
  if (state.mode === 'mine' || !state.epic) {
    const columns = new Map<string, ColumnNode>();
    for (const card of state.cards) {
      const name = card.column || 'No column';
      const node = columns.get(name) ?? { kind: 'column', column: name, cards: [] };
      node.cards.push(toNode(card));
      columns.set(name, node);
    }
    return [...columns.values()];
  }
  // The Hub counts every card, including any the list leaves out; only the
  // cards outside a phase are counted here, from the list.
  const { epic } = state;
  const rows: EpicNode[] = [{ kind: 'epic', epic, done: epic.done, total: epic.total }];
  const phaseRow = (phase: EpicProgressPhase | null, cards: EpicProgressCard[]): PhaseNode => {
    const c = phase ? { done: phase.done, total: phase.total } : counts(cards);
    return {
      kind: 'phase',
      phase,
      cards: cards.map(toNode),
      ...c,
      finished: c.total > 0 && c.done === c.total,
    };
  };
  for (const phase of state.phases) {
    rows.push(
      phaseRow(
        phase,
        state.cards.filter((c) => c.phaseId === phase.id),
      ),
    );
  }
  const loose = state.cards.filter((c) => c.phaseId === null);
  if (loose.length) rows.push(phaseRow(null, loose));
  return rows;
}

export function childrenOf(node: EpicNode): CardNode[] {
  return node.kind === 'phase' || node.kind === 'column' ? node.cards : [];
}

/** Codicon per column state. */
export const CARD_STATE_ICON: Record<EpicCardState, string> = {
  not_started: 'circle-large-outline',
  in_progress: 'sync',
  review: 'eye',
  done: 'pass-filled',
  cancelled: 'circle-slash',
};

export function phaseIcon(node: PhaseNode): string {
  if (node.finished) return 'pass-filled';
  if (node.phase?.current) return 'play-circle';
  return 'circle-large-outline';
}

export function phaseLabel(node: PhaseNode): string {
  return node.phase ? node.phase.name : 'Not in a phase';
}

export function phaseDescription(node: PhaseNode): string {
  const progress = `${node.done}/${node.total}`;
  return node.phase?.current && !node.finished ? `${progress} · running now` : progress;
}

export function cardDescription(card: EpicProgressCard): string {
  const parts = [card.column];
  if (card.assignee) parts.push(card.assignee);
  if (card.blocked) parts.push('blocked');
  if (card.current) parts.push('this session');
  return parts.filter(Boolean).join(' · ');
}

export function cardTooltip(card: EpicProgressCard): string {
  const lines = [`${card.title} (${card.shortId})`, `Column: ${card.column || 'none'}`];
  lines.push(`Assignee: ${card.assignee ?? 'nobody'}`);
  if (card.blocked) lines.push('Blocked by a card that is not done.');
  if (card.current) lines.push('This session works on this card.');
  return lines.join('\n');
}

/** The view title: the epic's own view, or the owner's cards when the session has none. */
export function epicViewTitle(state: EpicProgress | null): string {
  return state?.loaded && state.mode === 'mine' ? 'My cards' : 'Epic';
}

/** The line under the view title, or above an empty tree; undefined when the tree says enough. */
export function epicViewMessage(
  state: EpicProgress | null,
  connected: boolean,
): string | undefined {
  if (!connected) return 'This editor is not connected to an Agent Hub session.';
  if (!state) return 'Loading the board…';
  if (!state.hubReachable) {
    return state.loaded
      ? 'Agent Hub is unreachable. Showing the last board it sent.'
      : 'Agent Hub is unreachable. The board will show once it answers.';
  }
  if (!state.loaded) return 'Loading the board…';
  if (!state.cards.length) {
    return state.mode === 'epic'
      ? 'This epic has no cards yet.'
      : 'This session has no epic, and no open cards are assigned to you.';
  }
  if (state.truncated) {
    return state.mode === 'epic'
      ? 'Some cards are not listed; the counts include them. Open the epic in the panel to see every card.'
      : 'Some cards are not listed. Open the board in the panel to see every card.';
  }
  return undefined;
}

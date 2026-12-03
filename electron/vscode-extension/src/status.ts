import type { EditorSessionContext } from '../../code-mode-editor-protocol.js';

export type StatusCard = EditorSessionContext['card'];

const TITLE_MAX = 40;

/** Status bar text treats `$(name)` as an icon; keep Hub text literal. */
function literal(text: string): string {
  return text.replace(/\$\(/g, '$​(');
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** `<card short id> <title> · <branch>`, the branch alone without a linked card. */
export function statusText(card: StatusCard, branch: string | null): string {
  const parts: string[] = [];
  if (card) {
    const title = card.title ? ` ${literal(truncate(card.title, TITLE_MAX))}` : '';
    parts.push(`$(checklist) ${card.shortId}${title}`);
  }
  if (branch) parts.push(`$(git-branch) ${literal(branch)}`);
  return parts.length ? parts.join('  ') : '$(comment-discussion) Agent Hub';
}

export function statusTooltip(card: StatusCard, branch: string | null): string {
  const lines = ['Agent Hub: click to focus the session chat'];
  if (card) lines.push(`Card ${card.shortId}: ${card.title}`);
  if (branch) lines.push(`Branch: ${branch}`);
  return lines.join('\n');
}

/**
 * Pieces shared by the editor features that mark lines in place (per-hunk
 * review of agent turns, inline edit): a solid gutter bar and a Markdown
 * code fence that survives backticks in the code.
 */
import * as vscode from 'vscode';

/** A 4px solid bar for `gutterIconPath`. */
export function gutterBar(color: string): vscode.Uri {
  return vscode.Uri.parse(
    `data:image/svg+xml;base64,${Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="16"><rect width="4" height="16" fill="${color}"/></svg>`,
    ).toString('base64')}`,
  );
}

/** `text` in a Markdown code fence longer than any backtick run inside it. */
export function fence(text: string, language = ''): string {
  let longest = 2;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${language}\n${text}\n${ticks}`;
}

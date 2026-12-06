/**
 * Pieces shared by the editor features that mark lines in place (per-hunk
 * review of agent turns, inline edit): a bar at the left edge of the line in
 * a theme color, and a Markdown code fence that survives backticks in the code.
 */
import * as vscode from 'vscode';

/**
 * Whole-line decoration options for a 2px bar at the left edge of the code,
 * in a theme color (one of the extension's contributed colors), so it
 * follows whichever theme is active.
 */
export function lineBar(themeColorId: string): vscode.DecorationRenderOptions {
  return {
    isWholeLine: true,
    borderColor: new vscode.ThemeColor(themeColorId),
    borderStyle: 'solid',
    borderWidth: '0 0 0 2px',
  };
}

/** `text` in a Markdown code fence longer than any backtick run inside it. */
export function fence(text: string, language = ''): string {
  let longest = 2;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${language}\n${text}\n${ticks}`;
}

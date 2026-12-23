/**
 * The agent's `editor` ReAct tool: show a file in the editor of the session's
 * Code view. It uses the devtools line to Electron main, so it exists exactly
 * where the debug browser does: a session with a Code view open on this machine.
 */
import type { EditorOpenAction } from '../../shared/utils/editorTool.js';
import type { DevtoolsContext, DevtoolsStepOutcome } from './devtools-react.js';

/** Prompt documentation, added only when the session has a Code view open. */
export const EDITOR_PROMPT_SECTION = `\n\n## Code view editor (editor tool)
The human has this session open in Agent Hub's Code view, which has its own editor. "The editor", "open it" or "show me the file" means that editor. Open a file there with a naked block: \`<agenthub:react>{"actions":[{"tool":"editor","op":"open","path":"src/App.tsx","line":42}]}</agenthub:react>\` (\`path\` inside the session folder; \`line\` and \`column\` optional, from 1; one action per file, the last one ends up in front). Do not launch Cursor, VS Code or another external editor from the shell unless the human names that app.`;

export async function runEditorReActStep(
  sessionId: string,
  action: EditorOpenAction,
  context: DevtoolsContext | null,
): Promise<DevtoolsStepOutcome> {
  const at = action.line
    ? `${action.path}:${action.line}${action.column ? `:${action.column}` : ''}`
    : action.path;
  const failed = (code: string, why: string): DevtoolsStepOutcome => ({
    markdown: `## Editor: open failed\n\n${at}: ${why}\n\nTell the human; do not open another editor app instead.`,
    hostExit: 1,
    hostDetail: code,
  });
  if (!context) {
    return failed(
      'not_here',
      'the `editor` tool opens files in the Code view of the Agent Hub desktop app, and this session does not run there.',
    );
  }
  const r = await context.drive(sessionId, {
    op: 'open_file',
    path: action.path,
    ...(action.line ? { line: action.line } : {}),
    ...(action.column ? { column: action.column } : {}),
  });
  if (!r.ok) return failed(r.code, r.error);
  return {
    markdown: `## Editor: opened\n\n${at} was sent to the editor in this session's Code view.`,
    hostExit: 0,
    hostDetail: 'ok',
  };
}

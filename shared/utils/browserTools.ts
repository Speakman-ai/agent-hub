/** Whether an agent's browser and preview tools are on, and the copy for its switch. */

export const BROWSER_TOOLS_HINT =
  'When ON, this agent can open web pages and the session preview in a browser. The QA agent needs it to test the app. On by default.';

/** The agent's own setting wins, then the project default, then on. */
export function browserToolsOn(
  agent: { browserToolsEnabled?: boolean } | null | undefined,
  project?: { browserToolsDefaultEnabled?: boolean } | null,
): boolean {
  return agent?.browserToolsEnabled ?? project?.browserToolsDefaultEnabled ?? true;
}

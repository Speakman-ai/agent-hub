/**
 * One short line for what a background run is doing right now, from the
 * stream events of its turn ("Reading a page", "Running a command"). Pure, so
 * web and mobile word it the same way.
 */

const TOOL_LABELS: Record<string, string> = {
  Bash: 'Running a command',
  BashOutput: 'Running a command',
  Read: 'Reading a file',
  NotebookRead: 'Reading a file',
  Grep: 'Searching files',
  Glob: 'Searching files',
  LS: 'Searching files',
  WebFetch: 'Reading a page',
  WebSearch: 'Searching the web',
  Edit: 'Editing a file',
  MultiEdit: 'Editing a file',
  Write: 'Editing a file',
  NotebookEdit: 'Editing a file',
  Task: 'Working with a helper',
  Agent: 'Working with a helper',
};

/** Hub wrappers a run calls from the shell, by what they mean to the person. */
const COMMAND_LABELS: Array<[RegExp, string]> = [
  [/\brelay\.sh\s+start\b/, 'Starting a session'],
  [/\brelay\.sh\s+send\b/, 'Messaging a session'],
  [/\b(board|kanban-[a-z-]+|epics)\.sh\b/, 'Updating the board'],
  [/\bwiki(-[a-z]+)?\.sh\b/, 'Reading the wiki'],
  [/\bgoogle-mail\.sh\b/, 'Checking mail'],
  [/\bgoogle-cal\.sh\b/, 'Checking the calendar'],
  [/\bchat\.sh\b/, 'Posting to chat'],
];

/**
 * The label for one stream event, or null when the event says nothing new
 * (results, text, bookkeeping tools), so the last label stays up.
 */
export function backgroundActivityLabel(event: unknown): string | null {
  if (!event || typeof event !== 'object') return null;
  const e = event as { type?: unknown; tool?: unknown; input?: unknown };
  if (e.type === 'thinking') return 'Thinking';
  if (e.type === 'browser_tool_activity') return 'Using the browser';
  if (e.type !== 'tool_use' || typeof e.tool !== 'string') return null;
  if (e.tool === 'TodoWrite') return null;
  if (e.tool === 'Bash') {
    const command = (e.input as { command?: unknown } | null)?.command;
    if (typeof command === 'string') {
      for (const [pattern, label] of COMMAND_LABELS) if (pattern.test(command)) return label;
    }
  }
  return TOOL_LABELS[e.tool] ?? 'Using a tool';
}

/** Whether a stream event is worth forwarding to a background activity view. */
export function isBackgroundActivityEvent(event: unknown): boolean {
  return backgroundActivityLabel(event) !== null;
}

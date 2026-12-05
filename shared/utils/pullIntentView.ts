/**
 * Display model for the request behind a pull request (`GET
 * /api/projects/:projectId/pulls/:number/intent`). Web and mobile both show
 * it above the diff, so the wording and collapse rules live here.
 */

export interface PullIntentRecord {
  sessionId: string;
  sessionName: string;
  agentId: string;
  agentName: string | null;
  createdAt: string;
  promptVisible: boolean;
  prompt: string | null;
  promptTruncated: boolean;
  promptAt: string | null;
  followUpCount: number;
}

/** Collapsed prompts show at most this many lines or characters. */
export const INTENT_PREVIEW_LINES = 6;
export const INTENT_PREVIEW_CHARS = 600;

export interface PullIntentView {
  sessionId: string;
  agentId: string;
  /** "Asked of Dev Agent in “Session name”" */
  heading: string;
  /** Full prompt text, null when hidden or missing. */
  prompt: string | null;
  /** Shortened prompt for the collapsed state; equals `prompt` when short. */
  preview: string | null;
  collapsible: boolean;
  /** Muted line under the prompt, or null. */
  footnote: string | null;
}

export function buildPullIntentView(intent: PullIntentRecord): PullIntentView {
  const who = intent.agentName || intent.agentId;
  const heading = intent.sessionName
    ? `Asked of ${who} in “${intent.sessionName}”`
    : `Asked of ${who}`;
  const prompt = intent.promptVisible && intent.prompt ? intent.prompt.trim() : null;

  let preview = prompt;
  if (prompt) {
    const lines = prompt.split('\n');
    let cut = lines.slice(0, INTENT_PREVIEW_LINES).join('\n');
    if (cut.length > INTENT_PREVIEW_CHARS) cut = cut.slice(0, INTENT_PREVIEW_CHARS);
    if (cut.length < prompt.length) preview = `${cut.trimEnd()}…`;
  }

  const notes: string[] = [];
  if (!intent.promptVisible) {
    notes.push('The prompt is private to the session owner.');
  } else if (!prompt) {
    notes.push('The session has no prompt on record.');
  }
  if (intent.promptVisible && intent.followUpCount > 0) {
    notes.push(
      `${intent.followUpCount} follow-up message${intent.followUpCount === 1 ? '' : 's'} in the session.`,
    );
  }
  if (prompt && intent.promptTruncated)
    notes.push('Prompt shortened; open the session for the rest.');

  return {
    sessionId: intent.sessionId,
    agentId: intent.agentId,
    heading,
    prompt,
    preview,
    collapsible: Boolean(prompt && preview !== prompt),
    footnote: notes.length ? notes.join(' ') : null,
  };
}

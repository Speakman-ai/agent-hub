/**
 * Copy for the auto-resume that follows a server restart.
 *
 * A restart drains every tracked CLI child by process *group*
 * (`killAllTrackedProcessGroups` in `process-groups.ts`), so the agent's whole
 * subtree dies with it: `run_in_background` bash jobs, dev servers, test runs,
 * docker builds, and anything those spawned. Hub-owned background shells are
 * separately reaped and flipped to `failed` by the background-shell boot
 * reconcile.
 *
 * The resumed CLI cannot observe any of that. Its transcript ends with it
 * launching the work, so a prompt that only says "continue where you left off"
 * sends it straight back to tailing a log nothing is writing to, waiting on a
 * process the Hub already killed. State the kill explicitly instead.
 */

/** A Hub-owned background shell that a restart orphaned. */
export interface KilledBackgroundShell {
  id: string;
  command: string;
  label?: string | null;
}

const INTERRUPTED_HEADING = 'ℹ️ Session interrupted by server restart. Resuming automatically…';

/** How `saveErrorMessage` starts an error it stores as an assistant message. */
const ERROR_HEADING = '⚠️ Error:';

/** True for what the Hub writes under the agent's role around a restart: no turn said it. */
export function isHubInterruptionNotice(content: string): boolean {
  return content.startsWith(INTERRUPTED_HEADING) || content.startsWith(ERROR_HEADING);
}

/** Beyond this, the list is truncated with a "+N more" line. */
const MAX_LISTED_SHELLS = 10;

/** Commands can be arbitrarily long; keep the prompt readable. */
const MAX_COMMAND_CHARS = 200;

const KILLED_PROCESSES_SENTENCE =
  'The restart killed every process this session had started — background shell jobs, dev servers, test runs, builds, and anything they spawned. None of it survived.';

const DO_NOT_WAIT_SENTENCE =
  'Do not wait on, poll, or tail any of that earlier work. Re-check state directly and relaunch whatever you still need before continuing.';

function truncateCommand(command: string): string {
  const flat = command.replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_COMMAND_CHARS) return flat;
  return `${flat.slice(0, MAX_COMMAND_CHARS - 1)}…`;
}

/**
 * Render the killed-shell list, or an empty string when there is nothing to
 * list. Callers concatenate with `\n\n` and drop empties.
 */
export function formatKilledShellLines(shells: readonly KilledBackgroundShell[]): string {
  if (shells.length === 0) return '';
  const shown = shells.slice(0, MAX_LISTED_SHELLS);
  const lines = shown.map((shell) => {
    const command = truncateCommand(shell.command);
    const label = shell.label?.trim();
    return label ? `- ${label}: \`${command}\`` : `- \`${command}\``;
  });
  const remaining = shells.length - shown.length;
  if (remaining > 0) lines.push(`- …and ${remaining} more`);
  return ['Background shells killed by the restart:', ...lines].join('\n');
}

function joinSections(sections: Array<string | null | undefined>): string {
  return sections
    .map((section) => section?.trim() ?? '')
    .filter((section) => section.length > 0)
    .join('\n\n');
}

export interface RestartResumeNoticeOptions {
  /** Assistant text streamed before the restart, if any. */
  partial?: string | null;
  killedShells?: readonly KilledBackgroundShell[];
}

/**
 * The `role=assistant` line written into the transcript so the human sees why
 * the session jumped, and what the restart took down with it.
 */
export function buildRestartResumeNotice(options: RestartResumeNoticeOptions = {}): string {
  const partial = options.partial?.trim() ?? '';
  return joinSections([
    INTERRUPTED_HEADING,
    KILLED_PROCESSES_SENTENCE,
    formatKilledShellLines(options.killedShells ?? []),
    partial ? `Partial output before interruption:\n${partial}` : null,
  ]);
}

export interface RestartResumePromptOptions {
  /**
   * True when the engine can resume its own transcript. Without one, the
   * original task prompt is replayed instead of a "continue" instruction.
   */
  hasEngineSession: boolean;
  /** The interrupted task's original prompt, replayed when there is no engine session. */
  taskPrompt?: string | null;
  killedShells?: readonly KilledBackgroundShell[];
  /**
   * The interrupted turn was working for a Finalize run. Its task is then always
   * repeated, also for an engine that resumes its transcript: the turn may have
   * been cut off before the engine stored it.
   */
  forFinalize?: boolean;
  /** The user already saw the interrupted turn's output (a graceful shutdown saved it). */
  partialAlreadyShown?: boolean;
}

const ALREADY_SHOWN_SENTENCE =
  'The user already saw what you wrote before the restart. Do not repeat it; continue from where that output stopped.';

const FINALIZE_TAIL =
  'You were working on the following for Finalize. Changes you had not committed are still in the worktree, so check `git status` first. Finish what is open, commit, and end your turn.';

/**
 * The turn content handed to the resumed CLI. The kill statement leads, because
 * the failure mode this fixes is the agent acting on a stale belief that its
 * long-running work is still in flight.
 */
export function buildRestartResumePrompt(options: RestartResumePromptOptions): string {
  const taskPrompt = options.taskPrompt?.trim() ?? '';
  const tail =
    options.forFinalize && taskPrompt
      ? `${FINALIZE_TAIL}\n\n${taskPrompt}`
      : options.hasEngineSession
        ? 'Please continue where you left off. If you were in the middle of a task, pick up from where you stopped.'
        : taskPrompt || 'Please continue where you left off.';
  return joinSections([
    'The server restarted while you were working.',
    KILLED_PROCESSES_SENTENCE,
    formatKilledShellLines(options.killedShells ?? []),
    DO_NOT_WAIT_SENTENCE,
    options.partialAlreadyShown ? ALREADY_SHOWN_SENTENCE : null,
    tail,
  ]);
}

/** What a session is told when an interrupted turn does not come back. */
export function buildResumeFailedNotice(
  why: string,
  next: 'finalize_starts' | 'finalize_after_chat' | 'finalize_by_hand' | null,
): string {
  const reason = why.trim().replace(/[.\s]+$/, '');
  return `The turn that a server restart interrupted could not be resumed: ${reason}. ${finalizeNextStep(next)}`;
}

/** What happens to the Finalize run the turn was working for. */
export function finalizeNextStep(
  next: 'finalize_starts' | 'finalize_after_chat' | 'finalize_by_hand' | null,
): string {
  switch (next) {
    case 'finalize_starts':
      return 'Finalize starts again now, without that turn.';
    case 'finalize_after_chat':
      return 'Finalize starts again after the next turn of this session.';
    case 'finalize_by_hand':
      return 'Finalize was not started again, because this session does not start it by itself. Check the changes, then press Finalize.';
    default:
      return 'Send a message to continue.';
  }
}

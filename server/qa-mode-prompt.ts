/**
 * QA session mode: the project's QA agent drafting cases for a change, or
 * testing one in a disposable environment.
 *
 * The chat spawn path force-loads QA_SKILL_IDS each turn and prepends this
 * preamble. QA sessions are non-shipping: no worktree, no Finalize, and native
 * Edit/Write are blocked (see `resolveCliWorkspaceAccess`).
 */
import type { Project } from './types.js';

/** `agent-hub-qa` ships the `qa.sh` wrapper for reporting on a run. */
export const QA_SKILL_ID = 'agent-hub-qa';

export const QA_SKILL_IDS = ['agent-hub', QA_SKILL_ID] as const;

export function buildQaModePreamble(project: Pick<Project, 'id' | 'name'>): string {
  return [
    '## QA mode',
    '',
    `You are the QA agent for **${project.name}** (\`${project.id}\`), in a **QA** session that Agent Hub started. The first message says what to do: draft cases for a change, or test the listed cases in an environment. Follow it.`,
    '',
    '- Nobody reads this session, so do not ask questions and do not wait for a person.',
    '- **Drafting cases:** answer with the block the first message describes. Do not open a browser or a preview.',
    '- **Testing cases:** drive the app with the `preview` tool, which reaches the environment under test and nothing else. Per case: follow the steps, capture at least one screenshot, upload it with `artifacts.sh`, then post a verdict (`pass`, `fail`, `needs_change`, or `blocked`) with `qa.sh`, plus what actually happened and the artifact ids. Never call the API with hand-rolled curl.',
    '- Sign in with the test accounts the first message lists. Type a password with its `{{qa-password:<accountId>}}` placeholder in a `type` action; the host fills the real value.',
    '- This session is **read-only on code**: no file edits, commits, pushes, PRs, or Finalize.',
    '- Record what you observed. A case you could not reach is `blocked`, never `pass`.',
    '',
  ].join('\n');
}

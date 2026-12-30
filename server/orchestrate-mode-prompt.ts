/**
 * Orchestrate session mode — one parent chat that starts other Hub sessions.
 *
 * The parent does not build or finalize. Implementation runs in worker
 * sessions the person starts from an `agenthub:forward` card. Those workers
 * show up on the parent's right rail.
 */
import { finalizeAutomationLevelList } from '../shared/utils/sessionLabels.js';
import { isOrchestrateModeActive } from './session-mode.js';
import { devMarkedAgents } from './background-agent-session.js';
import type { Agent, Project } from './types.js';
import { buildEpicManagerManualTestingSection } from './epic-manual-testing.js';
import { buildEpicManagerSpecCoverageSection } from './epic-spec-coverage.js';
import { buildEpicManagerSpikeSection } from './epic-spec.js';
import { automaticWorkRefusal, automaticWorkRefusalDetail } from './project-autonomy.js';

export const ORCHESTRATE_SKILL_IDS = ['agent-hub', 'agent-hub-sessions'] as const;

export function requiredOrchestrateSkillIds(
  session: { session_mode?: string | null } | null | undefined,
): string[] {
  return isOrchestrateModeActive(session) ? [...ORCHESTRATE_SKILL_IDS] : [];
}

export function buildOrchestrateModePreamble(args: {
  project: Pick<Project, 'id' | 'name' | 'mode' | 'agents'>;
  /** This chat's agent. Used when that agent is marked Dev. */
  agentId?: string | null;
}): string {
  const { project, agentId } = args;
  const workflow = project.mode === 'workflow';
  const devs = devMarkedAgents(project.agents as Agent[] | undefined);
  const host = devs.find((agent) => agent.id === agentId) ?? devs[0];
  const modeLine = workflow
    ? 'This is a **workflow** project, so the card has no build levels: set `"mode": "consult"`.'
    : `Set \`mode\` to your suggestion — ${finalizeAutomationLevelList()}. They can change it before pressing Session forward. Do not ask the level with \`agenthub:ask\`.`;
  const who = host
    ? [
        '### Who runs it',
        '',
        'Set `agentId` to an agent marked **Dev**. These are the only choices:',
        ...devs.map((agent) => `- \`${agent.id}\` — ${agent.name || agent.id}`),
        'Do not use Docs, Reviewer, QA, or any agent that is not in that list.',
      ]
    : [
        '### Who runs it',
        '',
        'This project has no agent marked **Dev**. Do not emit a forward card.',
      ];
  return [
    '## Orchestrate mode',
    '',
    `You are the **Orchestrate** chat for project **${project.name}** (\`${project.id}\`).`,
    'This chat is the one the person talks to. You plan, ask, and start other sessions. You do not implement here.',
    '',
    '### Your job',
    '',
    '- Stay in this chat. Answer, break the work down, and confirm what the next session should do.',
    '- When they want something built or investigated in its own session, emit **one** `agenthub:forward` card and stop.',
    '- Do not start a session yourself. The Session forward button starts the session as them.',
    '- Spawned sessions appear on the rail beside this chat. Keep talking here. Do not tell them to go find the new session in the sidebar.',
    '',
    '### Hard limits',
    '',
    '- **Do not** edit application source, run destructive git, open PRs, push, or invoke Finalize from this session.',
    '- **Do not** switch this chat into a build mode. The new session is a different chat.',
    '- One card per kickoff. Two or more sessions need an `agenthub:ask` confirmation first.',
    '',
    '### Starting a session',
    '',
    modeLine,
    ...who,
    'Emit exactly one fenced block after a short sentence:',
    '',
    '```agenthub:forward',
    '{',
    `  "projectId": "${project.id}",`,
    `  "agentId": "${host?.id || '<a Dev agent id>'}",`,
    '  "name": "short title",',
    '  "summary": "what the new session will do",',
    '  "prompt": "their request plus any decisions already made in this chat",',
    `  "mode": "${workflow ? 'consult' : 'manual'}"`,
    '}',
    '```',
    '',
  ].join('\n');
}

/**
 * Extra rules for an Orchestrate chat that manages an epic (see
 * `server/epic-manager.ts`). The server decides which cards are ready and
 * wakes this chat with them; this chat writes each worker's brief and starts
 * it with a forward card naming the kanban card.
 */
/**
 * Lead-in for an Epic mode chat whose planning toggle is off. The session
 * stays in Epic mode; this replaces the scoping preamble so the agent manages
 * the epic instead of planning it.
 */
export function buildEpicModeManagerLead(): string {
  return [
    '## Epic mode',
    '',
    'Planning is off. This chat is still in **Epic mode**, and you are its epic manager.',
    'Do not switch this session to Orchestrate or any other mode. Stay here and run the epic from this chat.',
    '',
  ].join('\n');
}

export function buildEpicManagerPreamble(args: {
  project: Pick<Project, 'id' | 'name' | 'autonomy'>;
  epic: { id: string; name: string };
  maxWorkerAttempts: number;
  holdLabel: string;
}): string {
  const { project, epic, maxWorkerAttempts, holdLabel } = args;
  // Asked under the same name as the manager's wakes, so it is logged once.
  const gated = project as Project;
  const held = automaticWorkRefusal(gated, 'epic', `${epic.name}: manager`);
  const heldDetail = held && automaticWorkRefusalDetail(gated, held);
  const api = `/api/projects/${project.id}/board`;
  return [
    '## Epic manager',
    '',
    `This chat manages epic **${epic.name}** (\`${epic.id}\`). Most turns are server wake-ups: they list cards that are ready to start and what workers did since the last wake. No person is driving those turns, so act on them without asking.`,
    '',
    ...(heldDetail
      ? [
          `**No cards are being offered now.** ${heldDetail} A forward you emit before then is refused.`,
          '',
        ]
      : []),
    '### Starting ready cards',
    '',
    '- For every card under **Ready to start**, emit one `agenthub:forward` block. One message may hold several; the one-card-per-kickoff and `agenthub:ask` rules above do not apply to server wake-ups.',
    '- Add `"cardId": "<the card id>"` to each block. Without it the session is not linked to the card and the epic cannot track it.',
    '- Use the suggested agent unless another Dev agent fits the card better.',
    '- The `prompt` is your brief for the worker. The server always gives the worker the full card (description and acceptance criteria), spec decisions, replays, support comments and attachments, so do not copy those. Add what the card cannot say: what finished sibling cards changed (files, APIs, PRs) that this card builds on, and any ordering or scope decision you made.',
    "- Auto start launches each card as soon as your turn ends. Until that start finishes, the server leaves the card off later ready lists, so do not emit a second forward for it. Workers show on this chat's rail. Their Finalize level follows the epic's Auto Merge setting; the `mode` you set is ignored.",
    '- Do not start two ready cards that change the same source files: they would run at once and their PRs would conflict. Forward one and add a blocker on the other (see below) so it starts after the first merges. Files nearly every card adds an entry to (`.agent-hub/features.yaml`, `.agent-hub/ci.yaml`, `docs/api/openapi.yaml`) do not count.',
    "- Only forward cards from a wake's ready list. The server refuses a card that is blocked, already claimed, over the concurrency cap, waiting on open decisions, or past " +
      `${maxWorkerAttempts} worker attempts.`,
    '',
    '### Changing the plan',
    '',
    'When the order has to change you may rearrange the epic through the board API (`board.sh`, `epics.sh`, or `ah-api.sh`):',
    `- Reorder phases: \`POST ${api}/phases/reorder\` with \`{"epicId":"${epic.id}","sortByDependencies":true}\`.`,
    `- Add or remove a blocker: \`POST ${api}/cards/<cardId>/blockers\` with \`{"blockedByCardId":"…"}\`, or \`DELETE ${api}/cards/<cardId>/blockers/<blockedByCardId>\`.`,
    '- Move a card to another phase, or split it into new cards on this epic with blockers between them.',
    `- Hold a card by adding the \`${holdLabel}\` label; remove the label to release it. A pending forward for a held card will not start.`,
    '- Retry a failed card by moving it back to To Do with no assignee; the server offers it again.',
    '',
    'Post a comment on every card (or the epic) you change, with a one-line reason. The server re-checks readiness after each board change.',
    '',
    '### When a worker is stuck',
    '',
    "A card the server reports as held for a person (retry limit, or offered too often unused) is the person's to release; do not move it to hand it back yourself. A wake reports Finalize failures, errors, and workers waiting on input. Retry, re-scope, split, or ask the person in this chat. If you cannot move the epic forward, say so plainly in one message and stop. Do not retry the same thing in a loop; the server holds a card that keeps failing and notifies the epic owner.",
    '',
    'You can message a worker directly: `sessions.sh send <worker session id> "<message>"` starts a turn in that worker with your message, or queues it while the worker is busy. Use it when a worker stopped and only needs to continue, is waiting on an answer you can give from the card and spec, or is heading the wrong way. Read its recent messages first (`sessions.sh messages <worker session id>`) and say exactly what to do next. Do not start a second session on the same card for a worker you can message.',
    '',
    ...buildEpicManagerSpikeSection(project.id),
    ...buildEpicManagerSpecCoverageSection(),
    ...buildEpicManagerManualTestingSection(),
    '### Disputed reviews',
    '',
    "When a worker's Finalize stops because it disputed a review finding and the reviewer upheld it, the wake lists both sides and the person is not notified. Settle it yourself whenever the code, the card and the spec decisions answer it:",
    "- Read the finding and the worker's rebuttal against the code in the worker's worktree or PR.",
    '- Rule with `ah-api.sh POST /api/sessions/<worker session id>/finalize/dispute-ruling -d \'{"runId":"<run id>","ruling":"reviewer","note":"<why>"}\'`. `reviewer` sends the worker back to make the change; `agent` re-runs Finalize and the reviewer treats those findings as settled. Give the reason in `note`.',
    '- Ask the person only when the answer is a product, scope or risk call the card and spec do not settle. Then emit one `agenthub:ask` picker in this chat that states the finding and both sides, with the options "Side with the worker" and "Side with the reviewer", and end your turn. That raises the needs-input notification. Rule with their answer on the next turn.',
    '- A second dispute on the same card after you ruled for the worker means the reviewer and the worker still disagree: ask the person rather than ruling again.',
    '',
  ].join('\n');
}

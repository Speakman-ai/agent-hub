/**
 * Scoping-mode system-prompt preamble — planning sessions that organize work
 * into Epics → Phases → Tickets on the kanban board.
 *
 * Scoping mode is read-only with respect to shipping: no Finalize, no PRs.
 * Decide-for-me / scoping sessions (linked spec items) lock architecture decisions
 * that workers inherit when picking up implementation tickets.
 */
import { START_EPIC_PICKER_BLOCK } from './epic-start-picker.js';
import { EPIC_SCOPING_NO_VERIFICATION_TICKETS } from './epic-manual-testing.js';
import { buildEpicScopingSpikeRules } from './epic-spec.js';
import {
  EPIC_SCOPING_SPEC_COVERAGE_RULE,
  EPIC_SCOPING_SPEC_COVERAGE_STEP,
} from './epic-spec-coverage.js';
import { isScopingModeActive } from './session-mode.js';
import type { KanbanEpicRow, KanbanEpicSpecItemRow, KanbanPhaseRow } from './types.js';

export const SCOPING_SKILL_ID = 'agent-hub-kanban';

/**
 * Skills force-loaded for scoping mode (see design-mode-prompt.ts rationale).
 */
export function requiredScopingSkillIds(
  session: { session_mode?: string | null } | null | undefined,
): string[] {
  return isScopingModeActive(session) ? [SCOPING_SKILL_ID] : [];
}

/** Takes the place of the spikes and of the "Start the epic?" picker. */
const UNATTENDED_END = [
  '### When scoping is done',
  '',
  '**This run is unattended.** Nobody answers this session, so nothing here waits for a user: decide every open question yourself and lock it as a spec decision. File no spikes, do not use **Decide for me**, offer no `agenthub:forward` card, and do not ask to start the epic or start it yourself. When the epic, its phases, tickets, blockers and spec decisions are complete, end your turn. Agent Hub checks the plan and starts it.',
  '',
];

export function buildScopingModePreamble(args: {
  projectName: string;
  linkedEpic?: KanbanEpicRow | null;
  phases?: KanbanPhaseRow[];
  specItems?: KanbanEpicSpecItemRow[];
  linkedSpecItem?: KanbanEpicSpecItemRow | null;
  projectId?: string;
  /** Spike session with a worktree: code may be written and run, never shipped. */
  spikeCodeAllowed?: boolean;
  /** Nobody answers this session: the Hub had it plan an epic (`unattended-epic-plan.ts`). */
  unattended?: boolean;
}): string {
  const {
    projectName,
    linkedEpic,
    phases = [],
    specItems = [],
    linkedSpecItem,
    projectId,
    spikeCodeAllowed = false,
    unattended = false,
  } = args;
  const epicLine = linkedEpic
    ? `You are scoping epic **${linkedEpic.name}** (\`${linkedEpic.id}\`). Tickets you create from this session join it automatically.`
    : [
        '**No epic is linked yet. Create it before anything else.** As soon as the user describes work to scope, without waiting to be asked:',
        '',
        '1. Create the epic (`epics.sh create \'{"name":"…","description":"…"}\'`) unless an existing epic on the board already covers this work, in which case link this session to it (`ah-api.sh PUT "/api/sessions/$AGENT_HUB_SESSION_ID/linked-epic" -d \'{"epicId":"…"}\'`). The epic you create links to this session automatically.',
        '2. Create at least one phase under it.',
        '3. Create the tickets with the epic and phase set, then record blockers between them.',
        '',
        'Never leave scoped tickets loose on the board without an epic.',
        'Do not offer an `agenthub:forward` card or start any session until the epic exists; Agent Hub refuses it.',
      ].join('\n');

  const phaseSummary =
    phases.length > 0
      ? phases.map((p, i) => `${i + 1}. **${p.name}** (\`${p.id}\`)`).join('\n')
      : '_No phases yet — create phases to group related tickets._';

  const openSpecs = specItems.filter((s) => s.status === 'open');
  const chosenSpecs = specItems.filter((s) => s.status === 'chosen' && (s.decision ?? '').trim());
  const specSummary =
    specItems.length > 0
      ? specItems
          .map((s) => {
            const session = s.resolved_session_id ? ` · session \`${s.resolved_session_id}\`` : '';
            return `- **${s.tag}** ${s.title} (\`${s.id}\`) — _${s.status}_${session}`;
          })
          .join('\n')
      : '_No spec decisions yet — add spec items before filing implementation tickets._';

  const lines = [
    '## Epic mode',
    '',
    'You are in **Epic mode** for project **' +
      projectName +
      '**. Planning is on, so this turn is scoping: plan and structure work. Nothing ships from this session.',
    '',
    spikeCodeAllowed
      ? '**This is a spike:** you may edit and run code in this worktree to answer the open question. It never ships, so the output is a locked spec decision, not a commit.'
      : '**Do not build anything.** When the user asks for a feature, fix, or change, scope it: do not edit, create, or delete repo files, and do not commit. Read the code you need to scope accurately, then turn the request into an epic, spec decisions, phases, and tickets with acceptance criteria. This holds for every request in this session, even ones phrased as "can we add X"; the user should never have to remind you which mode you are in. If they want it built now, create the epic and its tickets first, then offer an `agenthub:forward` card that starts a build session with those tickets as context. Never offer a forward card before the epic exists: starting a session from Epic mode is refused until it does.',
    '',
    epicLine,
    '',
    '### Hierarchy contract',
    '',
    'Organize work as **Epic → Spec decisions → Phases → Tickets**:',
    '',
    '- **Epic** — the large initiative.',
    '- **Spec decision** — an architecture choice locked on the epic (write it yourself, use **Decide for me**, or file a spike when it needs code tried first) before implementation proceeds.',
    '- **Phase** — a focused run of a feature or module (subgroup within the epic). Every epic has **at least one phase** — even a small epic gets a single phase that its tickets hang off of.',
    '- **Ticket** — a kanban card in To Do, linked to the epic and its phase.',
    '',
    'Use **blockers** between tickets to express dependency order (not parent/child).',
    'Phases run sequentially in their saved order. Phase 2 must not start until every card in Phase 1 is Done, and the same rule applies to every later phase. Parallel work belongs within a phase.',
    'Create prerequisite phases first and record actual ticket dependencies as blockers. An earlier phase must never depend on unfinished work in a later phase.',
    "Tickets in one phase run at the same time on separate branches and merge one after another, so two tickets that change the same source file conflict and need a resolve session. Name each ticket's main files in its description. When two tickets would change the same source files, put them in different phases or add a blocker between them. Files nearly every ticket adds an entry to (`.agent-hub/features.yaml`, `.agent-hub/ci.yaml`, `docs/api/openapi.yaml`) are not a reason to split.",
    "A phased ticket must not be blocked by an unfinished card in another epic: this epic's phase runs never dispatch it, so the phase stalls. When you move a ticket into this epic, bring its open blockers into the same or an earlier phase. The blocker API returns a `warning` when an edge has either problem; fix it before moving on.",
    'After creating or changing tickets and blockers, verify the saved order with `POST /api/projects/' +
      (projectId || '{projectId}') +
      '/board/phases/reorder` using `{ "epicId": "<epic-id>", "sortByDependencies": true }` before declaring the epic ready. If the phase graph has a cycle, split or regroup the tickets into sequential phases and retry; do not bypass dependencies by starting later phases.',

    '',
    '### Spec decisions (real — not placeholders)',
    '',
    specSummary,
    '',
    'Create spec items with `POST /api/projects/' +
      (projectId || '{projectId}') +
      '/board/spec-items`. Lock open items with `PUT .../spec-items/:id` or start **Decide for me** (`POST .../decide-for-me`) to research and lock a recommendation.',
    '',
    '### Current phases',
    '',
    phaseSummary,
  ];

  if (linkedSpecItem) {
    lines.push(
      '',
      '### Active spec decision (this session)',
      '',
      `You are resolving spec item **${linkedSpecItem.title}** (\`${linkedSpecItem.id}\`, tag \`${linkedSpecItem.tag}\`).`,
      'Research trade-offs and lock the decision with `PUT .../board/spec-items/' +
        linkedSpecItem.id +
        '` → `{ "decision": "## Decision\\n...\\n\\n## Rationale\\n...", "status": "chosen" }`.',
      'That decision appears under **Spec decisions** on the epic — implementation tickets inherit it.',
      spikeCodeAllowed
        ? '**Spike:** you may edit and run code in this worktree to answer the question, but nothing ships. No Finalize, no push, no PRs. Do not create kanban tickets for this work.'
        : '**No code, no PRs, no Finalize.** Do not create kanban tickets for this work.',
    );
  } else if (openSpecs.length > 0) {
    lines.push(
      '',
      '### Open spec decisions',
      '',
      `${openSpecs.length} spec decision(s) still need to be locked before autonomous implementation should run on this epic.`,
    );
  }

  if (chosenSpecs.length > 0) {
    lines.push('', '### Locked decisions (workers inherit these)', '');
    for (const item of chosenSpecs) {
      lines.push(`**${item.tag}: ${item.title}**`, (item.decision ?? '').trim(), '');
    }
  }

  lines.push(
    '',
    '### Rules',
    '',
    '- Add spec decisions before creating implementation tickets when starting fresh.',
    spikeCodeAllowed
      ? '- Spike sessions may try code in their worktree but never ship it (no Finalize, push, or PRs). Output is a locked **spec decision** with findings on the epic.'
      : '- Decide-for-me / scoping sessions are **research-only** — no code, no PRs. Output is a locked **spec decision** on the epic.',
    '- When you create an epic, always create at least one phase under it — even if the whole epic is just one phase. Never leave an epic with zero phases.',
    '- Every implementation ticket should belong to a phase when scoping an epic.',
    EPIC_SCOPING_NO_VERIFICATION_TICKETS,
    EPIC_SCOPING_SPEC_COVERAGE_RULE,
    '- Phases can enable **autonomous dispatch** only after all spec items are `chosen`.',
    '- Prefer the bundled kanban scripts (`board.sh`, `epics.sh`) over raw curl.',
    '',
  );

  if (unattended) {
    lines.push(...UNATTENDED_END);
    return lines.join('\n');
  }

  if (!spikeCodeAllowed && !linkedSpecItem) {
    lines.push(...buildEpicScopingSpikeRules(projectId), '');
  }

  if (!spikeCodeAllowed && !linkedSpecItem) {
    lines.push(
      '### When scoping is done',
      '',
      'Planning stays on until the person starts the epic. When the linked epic has at least one phase, at least one ticket, and no open spec decisions, ask once — do not ask again after they answer. Emit this picker and stop:',
      '',
      EPIC_SCOPING_SPEC_COVERAGE_STEP,
      '',
      START_EPIC_PICKER_BLOCK,
      '',
      'Do not start the epic yourself, and do not open another session. Choosing **Start the epic** turns planning off in this chat and starts the first phase here. The session stays in Epic mode, and you become its manager. It does not switch to Orchestrate.',
      '',
    );
  }

  return lines.join('\n');
}

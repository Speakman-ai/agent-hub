/** First message of the session that plans the epic of a launch, with nobody to answer it. */
import { launchPlanItems } from './launch-plan-contract.js';
import { launchItemMark, type LaunchPlanContext } from './launch-plan-items.js';

/** The first epic is a first version, not the whole product. Agent Hub enforces these. */
export const LAUNCH_EPIC_LIMITS = { phases: 4, tickets: 12 } as const;

/** What a ticket's acceptance criteria are recognized by. */
export const ACCEPTANCE_HEADING = 'Acceptance criteria';

export function buildLaunchPlanPrompt(
  ctx: LaunchPlanContext & {
    /** The goals file, or null when it could not be read. */
    goals: string | null;
    /** The epic an earlier attempt made. It is finished, never replaced. */
    epicId: string | null;
    /** Why the last attempt did not count. */
    lastProblem: string | null;
  },
): string {
  const { project, description, goals, epicId, lastProblem } = ctx;
  const items = launchPlanItems(ctx);
  const requirements = items.filter((i) => i.kind === 'requirement');
  const rules = items.filter((i) => i.kind === 'rule');
  const section = (item: (typeof items)[number], heading: string) => [
    `### ${heading}`,
    '',
    item.text(ctx),
    '',
  ];
  return [
    `# Plan the first epic of ${project.name || project.id}`,
    '',
    '**Unattended run.** The project was created from the description below. You plan its first epic, Agent Hub has it built by other agents, and then puts the app live. Nobody reads this session and nobody will answer.',
    '',
    ...(epicId
      ? [
          `An earlier attempt made the epic \`${epicId}\`, which this session is linked to. Finish that one. Do not create another epic.`,
          '',
        ]
      : []),
    ...(lastProblem ? [`**The last attempt was not accepted:** ${lastProblem}`, ''] : []),
    '## Description',
    '',
    description.trim(),
    '',
    ...(goals ? ['## Goals', '', '````markdown', goals.trim(), '````', ''] : []),
    '## Rules of an unattended run',
    '',
    '- Never emit `agenthub:ask`, `agenthub:credential-request`, `agenthub:forward` or `agenthub:poller`, and never use the `approval`, `request_login` or Chrome `connect` actions. Agent Hub ends the run when you do. Do not ask in prose either. These rules replace any other instruction to ask or confirm.',
    '- Decide every open question yourself and record it as a spec decision with its reason. Where the description leaves something open, take the simplest choice that serves the goals.',
    '- Do not use **Decide for me**, file no spikes and start no session. Lock each spec item yourself.',
    '- Do not start the epic. Agent Hub checks the plan when your turn ends and starts it, after a person approved it where the project asks for that.',
    '- Write no code and change no file.',
    '',
    '## What the plan has to be',
    '',
    `- One epic, with at most ${LAUNCH_EPIC_LIMITS.phases} phases and ${LAUNCH_EPIC_LIMITS.tickets} tickets. It is the smallest version somebody can use for what the description is about. What does not fit is listed in the epic description under **Out of scope**.`,
    '- When the last ticket is merged, the app is deployed to the public. So the epic ends with something that can be deployed as it is.',
    '- The epic description says what is built, for whom, and every requirement.',
    '- At least one spec decision, such as the stack, and none left open.',
    '- Every ticket is in To Do, has no assignee, belongs to a phase of the epic, names its main files, and has a section `' +
      ACCEPTANCE_HEADING +
      '`. Record blockers between tickets where one needs another, never on a ticket of a later phase or of another epic.',
    '- The phases run one after another. Every phase has at least one ticket.',
    '',
    '## Requirements',
    '',
    'A ticket has to deliver each of these. Write its mark, exactly as given, into the acceptance criteria of that ticket. The agent who builds a ticket sees only the ticket and the epic, so copy into it what it needs to know from here.',
    '',
    ...requirements.flatMap((item) =>
      section(item, `${item.title} (\`${launchItemMark(item.id)}\`)`),
    ),
    '## Rules of the platform',
    '',
    'Copy each rule into every ticket it matters for.',
    '',
    ...rules.flatMap((item) => section(item, item.title)),
    '## How to end',
    '',
    'When the board has the whole plan, read it once more against this message and end your turn with a short summary. Agent Hub reads the board, not the summary.',
  ].join('\n');
}

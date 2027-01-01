/** First message of the session that plans the epic of a launch, with nobody to answer it. */
import { launchPlanItems } from './launch-plan-contract.js';
import { launchItemMark, leftOutMark, type LaunchPlanContext } from './launch-plan-items.js';
import { planFormRules, planItemSection, unattendedPlanRules } from './unattended-epic-plan.js';

/** The first epic is a first version, not the whole product. Agent Hub enforces these. */
export const LAUNCH_EPIC_LIMITS = { phases: 4, tickets: 12 } as const;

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
    ...unattendedPlanRules(
      'Where the description leaves something open, take the simplest choice that serves the goals.',
    ),
    '',
    '## What the plan has to be',
    '',
    `- One epic, with at most ${LAUNCH_EPIC_LIMITS.phases} phases and ${LAUNCH_EPIC_LIMITS.tickets} tickets. It is the smallest version somebody can use for what the description is about. What does not fit is listed in the epic description under **Out of scope**.`,
    '- When the last ticket is merged, the app is deployed to the public. So the epic ends with something that can be deployed as it is.',
    '- The epic description says what is built, for whom, and every requirement.',
    ...planFormRules(),
    '',
    '## Requirements',
    '',
    'A ticket has to deliver each of these. Write its mark, exactly as given, into the acceptance criteria of that ticket. The agent who builds a ticket sees only the ticket and the epic, so copy into it what it needs to know from here.',
    '',
    'One that says when it may be left out is fitted to this app. Where that is the case, plan no ticket for it and add a line with its mark and the reason to the epic description, under **Left out**. The reason says what it is about this app. Agent Hub does not take a plan that leaves one out silently. One ticket may deliver several that belong together.',
    '',
    ...requirements.flatMap((item) => [
      ...planItemSection(ctx, item, `${item.title} (\`${launchItemMark(item.id)}\`)`),
      ...(item.mayLeaveOut
        ? [
            `May be left out when ${item.mayLeaveOut}: \`- ${leftOutMark(item.id)} the reason\`.`,
            '',
          ]
        : []),
    ]),
    '## Rules of the platform',
    '',
    'Copy each rule into every ticket it matters for.',
    '',
    ...rules.flatMap((item) => planItemSection(ctx, item)),
    '## How to end',
    '',
    'When the board has the whole plan, read it once more against this message and end your turn with a short summary. Agent Hub reads the board, not the summary.',
  ].join('\n');
}

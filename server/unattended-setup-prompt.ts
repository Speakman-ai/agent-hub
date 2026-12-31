/** First message of an unattended setup session. The attended ones are in the wizard routes. */
import {
  SETUP_AGENT_STOP_REASONS,
  type SetupAgentStopReason,
  type SetupKind,
} from '../shared/utils/setupRecord.js';
import type { Project } from './types.js';

const SKILLS: Record<SetupKind, string> = {
  finalize: 'finalize-setup',
  dev_server: 'dev-server-setup',
  qa: 'qa-setup',
  replay: 'rum-setup',
};

const GOALS: Record<SetupKind, string> = {
  finalize:
    'Write `.agent-hub/ci.yaml` so that Finalize runs the checks this project already has, and run each of them once here.',
  dev_server:
    "Save the project's dev server config with `dev-server/setup-apply`, and show that this session's preview starts and renders the app.",
  qa: 'Get the project to pass the QA readiness check, with a seed and test accounts where it needs them. Agent Hub turns Finalize QA on in advisory mode itself once this work is merged.',
  replay:
    'Add the session replay recorder to the app, so that a recording of what a visitor saw reaches this project when the app fails in their browser. `recording` below has the address, the key and the test hosts; `scan` is the scan of the project.',
};

const COMMIT_RULES: Record<SetupKind, string> = {
  finalize:
    'Run every command of the config here first. Commit it with `finalize/setup-apply` only after they all pass.',
  dev_server:
    'Commit repository changes only after the preview is ready and renders. Change nothing when the config alone is enough.',
  qa: 'The readiness check only sees committed work, so commit before each check. Agent Hub ships nothing from a run that stops.',
  replay:
    'Commit with `rum/setup-apply` only after the app installs, builds, passes its tests and renders as before.',
};

const EXAMPLE_CHECK: Record<SetupKind, { what: string; how: string; result: string }> = {
  finalize: { what: 'Unit tests', how: 'npm test', result: 'exit 0, 14 passed' },
  dev_server: { what: 'The app renders', how: 'preview screenshot of /', result: 'The task list' },
  qa: { what: 'QA can test the app', how: 'readiness check', result: 'Testable' },
  replay: { what: 'The app builds with the recorder', how: 'npm run build', result: 'exit 0' },
};

const block = (value: object) =>
  ['<agenthub:setup-record>', JSON.stringify(value, null, 2), '</agenthub:setup-record>'].join(
    '\n',
  );

export function buildUnattendedSetupPrompt(args: {
  kind: SetupKind;
  project: Pick<Project, 'id' | 'name' | 'cwd'>;
  sessionId: string;
  draft: unknown;
}): string {
  const { kind, project, sessionId } = args;
  const skill = SKILLS[kind];
  const reasons = Object.entries(SETUP_AGENT_STOP_REASONS) as Array<[SetupAgentStopReason, string]>;
  return [
    `# Unattended setup of ${project.name || project.id}`,
    '',
    '**Unattended run.** Nobody reads this session and nobody will answer.',
    '',
    GOALS[kind],
    '',
    `Follow the \`${skill}\` skill as its section "When unattended" says. That section replaces every point where the walkthrough asks, confirms, waits for a person or hands back to one. If you do not see the text of the skill, load it first.`,
    '',
    '## Rules of an unattended run',
    '',
    '- Never emit `agenthub:ask`, `agenthub:credential-request`, `agenthub:forward` or `agenthub:poller`, and never use the `approval`, `request_login` or Chrome `connect` actions. Agent Hub ends the run when you do. Do not ask in prose either. These rules replace any other instruction to ask or confirm.',
    '- Decide each point from the repository, and keep the evidence: the file, the script, the output. When two choices are plausible, take the more conservative one and name the other as the alternative.',
    '- When a real input is missing, stop with a reason from the list below. Never make up a command, a port or a secret, and never save something you did not run.',
    '- Call the Hub with `ah-api.sh <METHOD> <path> -d <json>`, which is on your PATH, also where the skill shows `curl`.',
    '- You have no secrets to give. `secrets` in `setup-apply` is refused here. A value the app cannot start without, and that has no safe development default in the repository, is `missing_secret`.',
    `- ${COMMIT_RULES[kind]}`,
    '- Before you report `complete`, `git status` must be empty: commit every file the result needs, and delete or ignore what a command left behind. A file git ignores is missing in a fresh checkout, so nothing may depend on one.',
    '- Work only in this worktree and on its branch. Do not push, open a pull request or a ticket, call the route that completes the guided setup, or close anything. Agent Hub runs Finalize on your commit after you end the run.',
    '- You may end a turn without a record only while a background shell you started or a readiness check is still running. Agent Hub starts your next turn when it is done.',
    '',
    '## Values',
    '',
    `- PROJECT_ID: \`${project.id}\``,
    `- PROJECT_CWD, where the scan below was made: \`${project.cwd ?? ''}\``,
    `- Your session id, for \`setup-apply\`: \`${sessionId}\``,
    '',
    '## What Agent Hub found',
    '',
    'A scan of the project folder, which can be older than your worktree. Where they differ, your worktree is right.',
    '',
    '```json',
    JSON.stringify(args.draft, null, 2),
    '```',
    '',
    '## How to end the run',
    '',
    'End your last message with one record, as a naked tag and not in a code fence. Agent Hub reads only this block. When it is missing or malformed the run counts as failed. List every point you decided. When you are done and have seen it work:',
    '',
    block({
      kind,
      outcome: 'complete',
      decisions: [
        {
          question: 'What had to be decided',
          decision: 'What you chose',
          why: 'Why',
          evidence: ['package.json: scripts.test'],
          alternative: 'The other plausible choice, or null',
        },
      ],
      verified: [EXAMPLE_CHECK[kind]],
      undecided: [],
    }),
    '',
    'When you cannot go on, with the decisions made so far:',
    '',
    block({
      kind,
      outcome: 'stopped',
      reason: 'missing_input',
      detail: 'What is missing, and where you looked for it',
      decisions: [],
      undecided: [{ question: 'What could not be decided', missing: 'What would decide it' }],
    }),
    '',
    '`reason` is one of:',
    '',
    ...reasons.map(([code, meaning]) => `- \`${code}\`: ${meaning}`),
  ].join('\n');
}

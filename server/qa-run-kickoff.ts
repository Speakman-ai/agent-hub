/**
 * The message that opens the QA session of a run: the cases, the environment
 * they are tested in, how to sign in, and how to report.
 */
import { qaCaseScreenLabel } from '../shared/utils/qaScreenSize.js';
import { buildQaEnvironmentsBlock, type QaEnvironmentView } from './qa-environments.js';
import type { Project, QaCaseRow, QaPlanRow, QaRunRow } from './types.js';

/** For a session that tests what another one tried before it in the same environment. */
export const SECOND_ATTEMPT_NOTE = `### Second attempt

Another QA session has already tried these cases in this same environment. Form your own verdict from what you see: do not look up its results. What it did is still in the database, so a record may already exist or a list may be longer than a case expects. Work around that with new names and new records. If something it left makes a case impossible to carry out, mark the case \`blocked\` and say what is in the way.`;

type SeedCase = Pick<QaCaseRow, 'id' | 'title' | 'steps' | 'expected'> &
  Partial<Pick<QaCaseRow, 'screen_size'>>;

/** Only when a case needs it, so other runs read as before. */
function screenRule(cases: readonly SeedCase[]): string[] {
  if (!cases.some((c) => qaCaseScreenLabel(c.screen_size))) return [];
  return [
    '### Screen sizes',
    '',
    "Some cases name a screen. The host sets it: every `preview` step runs at the size of the first case that has no result yet, and cases without a screen run at the browser's own size. On tablet and phone screens a click is a finger touch. So finish and post each case before you start the next, in the order above. A result for a case tested out of turn at another size is refused (`409`, code `wrong_screen_size`). When the size changes, the open page is loaded again.",
    '',
  ];
}

function caseBlock(c: SeedCase, n: number): string {
  const screen = qaCaseScreenLabel(c.screen_size);
  return [
    `#### ${n}. ${c.title}`,
    '',
    `- **Case id:** \`${c.id}\``,
    ...(screen ? [`- **Screen:** ${screen}`] : []),
    `- **Steps:**`,
    '',
    c.steps.trim() || '_No steps written. Work them out from the title and say so in notes._',
    '',
    `- **Expected:** ${c.expected.trim() || '_Not written. Record what you observe._'}`,
  ].join('\n');
}

export interface QaRunSeedArgs {
  project: Pick<Project, 'id' | 'name'>;
  plan: Pick<QaPlanRow, 'id' | 'title' | 'goal'>;
  run: Pick<QaRunRow, 'id' | 'iteration'>;
  /** In-scope cases, in run order. */
  cases: SeedCase[];
  /** The commit the environment runs. */
  headSha: string;
  /** The test accounts of the project's environments, and the notes about them. */
  environments?: readonly QaEnvironmentView[];
  /** Extra run-specific instructions, placed before "What to do". */
  note?: string;
  /** Extra lines under a case, by case id. */
  caseNotes?: ReadonlyMap<string, string>;
}

const NO_ENVIRONMENT_ACCOUNTS =
  "No test accounts are defined for this environment. If the app asks for a login, use one the app shows on its own sign-in page or one given in the environment's notes. Accounts of deployed servers do not work here. If you cannot sign in, mark the cases that need it `blocked` and say so.";

/** How to report sign-ins, and what to do when an account is refused. */
function signInRules(planId: string, runId: string): string[] {
  const login = `qa.sh login ${planId} ${runId} --account <accountId>`;
  const post = `qa.sh result post ${planId} ${runId} --case <caseId> --verdict blocked`;
  return [
    'Use the account a case names, or one whose label or notes fit the role it needs. Without either, use the main account.',
    '',
    `- **Report every account you try**, once, right after you tried it: \`${login} --result signed_in|refused|broken --message "<word for word what the page showed>"\`. A refused account is reported to the people who look after the accounts, also when you then go on with another one.`,
    '- **`refused`**: the app answered and did not accept the username or password, whatever words it uses ("user not found", "invalid credentials"). Sign in with another account that can do the same job and go on with the case. Only when none works, post the case and name every account that could do it, each with its own `--account`. One is enough when no other has the role; leave out accounts that cannot do the case:',
    `  \`${post} --blocked-reason login_refused --account <accountId> [--account <accountId>]... --actual "<what you saw>" --screenshot <artifactId>\``,
    '- **`broken`**: the login page does not open, or the sign-in answers with a server error or not at all. The app may still be starting: wait a minute and try again first. If it still does not work, report it and post the case the same way with `--blocked-reason login_broken`. The server decides whether that is a failure of the change.',
    `- **Nobody can sign in:** when the first login of this run is refused, try the main account and up to two others with different roles. If all are refused, stop: not every account has to be tried. Post one case and add \`--all-remaining\`, which records every other case the same way and ends the run.`,
    '- The server checks that each of them was reported as refused in this run. When one was `broken` instead, it records the case as a broken login. `login_changed` means that somebody corrected the account meanwhile: read its username again with `qa.sh env list` and sign in with it.',
    '- A refused login is never a `fail` and never `missing_test_data`.',
  ];
}

/** The first user turn of a run's QA session. Pure. */
export function buildQaRunSeed(args: QaRunSeedArgs): string {
  const { project, plan, run, cases, headSha } = args;
  const environments = args.environments ?? [];
  const envBlock = buildQaEnvironmentsBlock(environments);
  const hasAccounts = environments.some((e) => e.accounts.length > 0);
  return [
    `[QA run #${run.iteration}] ${plan.title}`,
    '',
    `Execute run \`${run.id}\` (iteration ${run.iteration}) of QA plan \`${plan.id}\` in project \`${project.id}\`.`,
    '',
    `- **Commit under test:** \`${headSha}\`. This is a change that has not been merged or deployed yet.`,
    '- **Target:** a disposable environment running exactly that commit, with its own database. It is destroyed after this run, so creating, changing and deleting data in it is fine.',
    `- **Goal:** ${plan.goal.trim() || '_None given._'}`,
    // Never says that a case failed before: a second attempt has to be its own.
    `- Scope: the ${cases.length} case(s) below.`,
    '- **Tool:** the `preview` ReAct tool, which in this session drives that environment and nothing else. Use `navigate` with a route such as `/`, never a full URL. When a case names a full URL, use only its path. When `state` lists `ports`, each one opens at its `path`. `logs` reads the environment log. You cannot start or stop the environment.',
    '- **If the environment goes away**, `preview` says so. Mark every case without a result `blocked` with the reason it gives. Never test another URL instead: a deployed server does not run this commit.',
    '',
    '### Cases',
    '',
    cases
      .map((c, i) => [caseBlock(c, i + 1), args.caseNotes?.get(c.id)].filter(Boolean).join('\n'))
      .join('\n\n'),
    '',
    ...screenRule(cases),
    ...(envBlock ? [envBlock, ''] : []),
    '### Signing in',
    '',
    ...(hasAccounts ? signInRules(plan.id, run.id) : [NO_ENVIRONMENT_ACCOUNTS]),
    '',
    ...(args.note?.trim() ? [args.note.trim(), ''] : []),
    '### What to do',
    '',
    '1. The run is already **running**.',
    '2. For each case, in order: follow the steps, take at least one screenshot, upload it with `artifacts.sh put`, then post the verdict before moving on:',
    `   \`qa.sh result post ${plan.id} ${run.id} --case <caseId> --verdict pass|fail|needs_change|blocked --actual "<what you saw>" --screenshot <artifactId>\``,
    '3. A case you could not reach or execute is `blocked`, never `pass`.',
    "4. **Missing test data.** When a case needs records that are not there, first try to create them through the app's own screens, if that is a reasonable part of the test. If the test account cannot create them (history, records of other users, results of background jobs), do not improvise and do not record `fail`. Post the case as `blocked` with this reason and name what is missing: which records, in what state, for which user. The agent that wrote the change is then asked to add them:",
    `   \`qa.sh result post ${plan.id} ${run.id} --case <caseId> --verdict blocked --blocked-reason missing_test_data --missing-data "<which records, in what state, for which user>" --actual "<what you saw>" --screenshot <artifactId>\``,
    `   Use it only for data. A page that should list existing records and does not is a \`fail\`; a tool or environment problem is a plain \`blocked\`${hasAccounts ? ', and a login problem goes as described under "Signing in"' : ', and so is a login problem'}.`,
    '5. Nobody is watching this session, so never wait for a person: no questions, no `agenthub:credential-request` card, no sign-in handoff. The `approval` tool is not needed for anything done inside the environment.',
    '6. For a `fail` or `needs_change`, look at `{"tool":"preview","op":"errors"}` and `{"tool":"preview","op":"network","status":"error"}` and put what matters in `--actual`. It goes back to the agent that wrote the change.',
    '7. The server finishes the run once every case above has a result. Screenshot ids must be artifacts you uploaded in this session; any other id is refused.',
    '',
    'Do not edit code, commit, or touch the plan or its cases.',
  ].join('\n');
}

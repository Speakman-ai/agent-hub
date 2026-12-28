/**
 * What the QA agent is asked during a readiness check, and how it answers.
 *
 * The check is a hidden QA plan: signing in with the main test account, the main
 * screens, and with more accounts, signing in with a few of the others.
 * The answer to each is a JSON object in the result's `notes`, validated when it
 * is posted, so an unusable one goes straight back to the agent. The agent only
 * reports what it sees; `qa-readiness-judge.ts` decides what that comes to.
 *
 * What the browser recorded is read at the same moment, because the browser is
 * closed when the run ends. It is kept in memory: a check does not outlive its
 * process.
 */
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { getDb, getStmts, withDbHandle, type DbHandle } from './db.js';
import type { FeatureEntry } from './feature-map.js';
import { mainQaAccount } from '../shared/utils/qaEnvironments.js';
import { previewBrowserSessionId, resolvePreviewDriveOrigin } from './preview/preview-react.js';
import { qaRunCredentials } from './qa-run-credentials.js';
import { resolveSessionPreviewTarget } from './qa-run-preview-target.js';
import { collectSignInEvidence, type SignInEvidence } from './qa-sign-in-diagnosis.js';
import { QA_SIGN_IN_RESULTS } from './qa-schema.js';
import { approveQaPlan } from './qa-status.js';
import type { QaEnvironmentAccountView } from './qa-environments.js';
import type { QaCaseRow, QaPlanRow, QaRunRow } from './types.js';

export const QA_READINESS_MAX_SCREENS = 6;

/** Stored in `qa_cases.covers`. */
export type QaReadinessCase = 'sign_in' | 'main_screens' | 'other_accounts';

type Account = Pick<QaEnvironmentAccountView, 'id' | 'label' | 'username' | 'hasPassword'>;

/** The accounts a check signs in with: the main one, and some of the others. */
export interface ReadinessAccounts {
  main: Account | null;
  others: Account[];
}

export const QA_READINESS_MAX_OTHER_ACCOUNTS = 4;

const words = (label: string) => label.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The main account and up to four others. Those that were refused last time come
 * first, so that a repaired one is noticed. The rest is chosen by label, which
 * usually names the role: each next one shares the fewest words with those before.
 */
export function pickReadinessAccounts(
  accounts: readonly QaEnvironmentAccountView[],
  refusedIds: readonly string[] = [],
): ReadinessAccounts {
  const main = mainQaAccount(accounts);
  const left = accounts.filter((a) => a !== main && a.hasPassword);
  const others = left.filter((a) => refusedIds.includes(a.id));
  const seen = new Set([main, ...others].flatMap((a) => (a ? words(a.label) : [])));
  const known = (a: Account) => {
    const own = words(a.label);
    return own.filter((w) => seen.has(w)).length / Math.max(1, own.length);
  };
  const rest = left.filter((a) => !others.includes(a));
  while (rest.length > 0 && others.length < QA_READINESS_MAX_OTHER_ACCOUNTS) {
    const next = rest.reduce((best, a) => (known(a) < known(best) ? a : best));
    rest.splice(rest.indexOf(next), 1);
    others.push(next);
    for (const w of words(next.label)) seen.add(w);
  }
  return { main, others: others.slice(0, QA_READINESS_MAX_OTHER_ACCOUNTS) };
}

const text = (max: number) => z.string().trim().max(max);

export const SignInAnswerSchema = z.object({
  login: z.enum(['not_needed', 'signed_in', 'no_account', 'failed']),
  account: text(200).optional(),
  message: text(2_000).optional(),
});
export type SignInAnswer = z.infer<typeof SignInAnswerSchema>;

export const OtherAccountsAnswerSchema = z.object({
  accounts: z
    .array(
      z.object({
        id: text(64).min(1),
        result: z.enum(QA_SIGN_IN_RESULTS),
        message: text(2_000).optional(),
      }),
    )
    .max(QA_READINESS_MAX_OTHER_ACCOUNTS),
});
export type OtherAccountsAnswer = z.infer<typeof OtherAccountsAnswerSchema>;

export const ScreensAnswerSchema = z.object({
  screens: z
    .array(
      z.object({
        name: text(100).min(1),
        route: text(500).regex(/^\//, 'must be a route starting with "/"'),
        loaded: z.boolean(),
        hasData: z.boolean(),
        emptyByDesign: z.boolean().optional(),
        missing: text(500).optional(),
        screenshot: z.string().optional(),
      }),
    )
    .max(QA_READINESS_MAX_SCREENS),
});
export type ScreensAnswer = z.infer<typeof ScreensAnswerSchema>;
export type ScreenAnswer = ScreensAnswer['screens'][number];

/** The features a person can open directly, one per route, in the map's order. */
export function mainScreenCandidates(features: readonly FeatureEntry[]): FeatureEntry[] {
  const seen = new Set<string>();
  return features.filter((f) => {
    // A route with a placeholder cannot be opened as written.
    if (!f.route || /[:{}<>*[\]]/.test(f.route) || seen.has(f.route)) return false;
    seen.add(f.route);
    return true;
  });
}

interface OpenCheck {
  /** Routes the screens must come from. Null: the app's own navigation. */
  routes: ReadonlySet<string> | null;
  accounts: ReadinessAccounts;
  /** What the browser had recorded when each case was answered. */
  evidence: Map<string, Promise<SignInEvidence | null>>;
  /** What each account had signed in with when its case was answered, by account id. */
  credentials: Map<string, string>;
}

/** Checks going on in this process, by plan id. */
const open = new Map<string, OpenCheck>();

export function closeReadinessPlan(planId: string): void {
  open.delete(planId);
}

/** What the browser had recorded when the agent answered the case, or the one before it. */
export async function readinessEvidence(
  planId: string,
  forCase: QaReadinessCase,
): Promise<SignInEvidence | null> {
  return (await open.get(planId)?.evidence.get(forCase)) ?? null;
}

/** What the answers about signing in are about: credentials by account id. */
export function readinessCredentials(planId: string): ReadonlyMap<string, string> {
  return new Map(open.get(planId)?.credentials);
}

function parseNotes<T extends z.ZodTypeAny>(
  schema: T,
  notes: string | null | undefined,
): { ok: true; value: z.infer<T> } | { ok: false; problem: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(notes ?? '');
  } catch {
    return { ok: false, problem: '--notes must be the JSON object described in the case' };
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issue = parsed.error.issues[0]!;
  return { ok: false, problem: `--notes ${issue.path.join('.')}: ${issue.message}` };
}

export function readSignInAnswer(notes: string | null | undefined): SignInAnswer | null {
  const parsed = parseNotes(SignInAnswerSchema, notes);
  return parsed.ok ? parsed.value : null;
}

export function readOtherAccountsAnswer(
  notes: string | null | undefined,
): OtherAccountsAnswer | null {
  const parsed = parseNotes(OtherAccountsAnswerSchema, notes);
  return parsed.ok ? parsed.value : null;
}

function otherAccountsProblem(
  notes: string | undefined,
  asked: readonly Account[],
  blocked: boolean,
) {
  const answer = parseNotes(OtherAccountsAnswerSchema, notes);
  if (!answer.ok) return answer.problem;
  const { accounts } = answer.value;
  if (accounts.length === 0 && blocked) return null;
  const listed = new Set(accounts.map((a) => a.id));
  const left = asked.filter((a) => !listed.has(a.id));
  if (left.length > 0 || listed.size !== accounts.length || listed.size > asked.length) {
    return `--notes accounts: list each of these once: ${asked.map((a) => a.id).join(', ')}`;
  }
  const silent = accounts.find((a) => a.result !== 'signed_in' && !a.message);
  return silent
    ? `--notes accounts: say in "message" word for word what the page showed for ${silent.id}`
    : null;
}

export function readScreensAnswer(notes: string | null | undefined): ScreensAnswer | null {
  const parsed = parseNotes(ScreensAnswerSchema, notes);
  return parsed.ok ? parsed.value : null;
}

/**
 * Why a posted result cannot be used, written for the agent, or null. Only for
 * results of a `readiness` plan.
 */
export function readinessAnswerProblem(
  qaCase: Pick<QaCaseRow, 'plan_id' | 'covers'>,
  body: { verdict: string; notes?: string; screenshotArtifactIds?: string[] },
): string | null {
  if (qaCase.covers === 'sign_in') {
    const answer = parseNotes(SignInAnswerSchema, body.notes);
    if (!answer.ok) return answer.problem;
    const { login, account, message } = answer.value;
    if (login === 'failed' && !message) {
      return '--notes message: say word for word what the page showed when signing in failed';
    }
    const main = open.get(qaCase.plan_id)?.accounts.main;
    return main && (login === 'signed_in' || login === 'failed') && account !== main.id
      ? `--notes account: this case is about ${main.id} ("${main.label}") only`
      : null;
  }
  if (qaCase.covers === 'other_accounts') {
    const asked = open.get(qaCase.plan_id)?.accounts.others ?? [];
    return otherAccountsProblem(body.notes, asked, body.verdict === 'blocked');
  }
  const answer = parseNotes(ScreensAnswerSchema, body.notes);
  if (!answer.ok) return answer.problem;
  const { screens } = answer.value;
  if (screens.length === 0) {
    return body.verdict === 'blocked'
      ? null
      : '--notes screens: list the screens you opened. Only a blocked case may have none';
  }
  const listed = new Set(screens.map((s) => s.route));
  if (listed.size < screens.length) return '--notes screens: list each route once';
  const routes = open.get(qaCase.plan_id)?.routes;
  if (routes) {
    const foreign = screens.find((s) => !routes.has(s.route));
    if (foreign) return `--notes screens: ${foreign.route} is not one of the listed routes`;
    if (listed.size < Math.min(routes.size, QA_READINESS_MAX_SCREENS)) {
      const left = [...routes].filter((r) => !listed.has(r));
      return routes.size <= QA_READINESS_MAX_SCREENS
        ? `--notes screens: also report ${left.join(', ')}`
        : `--notes screens: report ${QA_READINESS_MAX_SCREENS} of the listed routes, not ${listed.size}`;
    }
  }
  for (const s of screens) {
    if (!s.loaded || (!s.hasData && !s.emptyByDesign)) {
      if (!s.missing) return `--notes screens: say in "missing" what ${s.name} lacks`;
    }
    if (s.loaded && !(s.screenshot && body.screenshotArtifactIds?.includes(s.screenshot))) {
      return `--notes screens: "screenshot" of ${s.name} must be the id of an artifact you also pass with --screenshot`;
    }
  }
  return null;
}

/**
 * Read what the browser recorded and which logins were tried, right after the agent posted a result and
 * before the run can end. Starts at once and never throws.
 */
export function noteReadinessAnswer(
  run: Pick<QaRunRow, 'id' | 'plan_id' | 'session_id'>,
  qaCase: Pick<QaCaseRow, 'covers'>,
): void {
  const check = open.get(run.plan_id);
  if (!check || !run.session_id) return;
  const forCase = qaCase.covers ?? '';
  const { main, others } = check.accounts;
  const answered = forCase === 'sign_in' ? [main] : forCase === 'other_accounts' ? others : [];
  const projectId = getStmts().getQaPlan.get(run.plan_id)!.project_id;
  for (const a of answered) {
    if (a) check.credentials.set(a.id, qaRunCredentials(run.id, projectId, a.id));
  }
  const earlier = check.evidence.get(forCase) ?? check.evidence.get('sign_in') ?? null;
  try {
    const target = resolveSessionPreviewTarget({
      stmts: getStmts(),
      sessionId: run.session_id,
      runtimes: [],
    });
    const pin = resolvePreviewDriveOrigin(target.runtime, target.ownerSessionId);
    if (!pin.ok) return;
    const now = collectSignInEvidence(previewBrowserSessionId(run.session_id), pin.origin);
    // The browser may already be closing; what was read before still holds.
    check.evidence.set(
      forCase,
      now.then((found) => found ?? earlier),
    );
  } catch (err) {
    console.warn(`[qa-readiness] reading the browser of plan ${run.plan_id} failed:`, err);
  }
}

const RETRY_STEP =
  'If the login page or the sign-in answers with a server error, or does not answer, the app may still be starting: wait a minute and try again, up to three times.';

const signInSteps = (
  main: Account | null,
) => `1. Open \`/\`. See whether the app shows its content or asks for a login.
2. If it asks for one, sign in with ${
  main
    ? `the main account, **${main.label}** (\`${main.id}\`), and no other. When the app refuses it, do not try another one here: that is the answer.`
    : 'an account the app itself shows on its sign-in page.'
} ${RETRY_STEP}
3. After signing in, open another page of the app and reload it. You are signed in only if the app still knows you.

Answer in \`--notes\` with one JSON object:
\`{"login":"signed_in","account":"${main ? main.id : '<label>'}","message":""}\`

- \`login\` is \`not_needed\` when the app has no login, \`signed_in\` when step 3 worked, \`no_account\` when a login is needed and there is no account to use, and \`failed\` for anything else, including when the page does not open at all or you land back on the login page.
- \`message\`: for \`failed\`, word for word what the page showed.`;

const otherAccountsSteps = (
  others: readonly Account[],
) => `Find out whether these accounts can sign in. Only that: do not open or judge any screens with them.

${others.map((a) => `- **${a.label}**: \`${a.id}\``).join('\n')}

For each one: sign out (or open the login page), sign in, and see whether the app lets you in. Then go on to the next. ${RETRY_STEP}

Answer in \`--notes\` with one JSON object, one entry per account:
\`{"accounts":[{"id":"${others[0]!.id}","result":"signed_in","message":""}]}\`

- \`result\` is \`signed_in\`, \`refused\` when the app did not accept the username or password, or \`broken\` when the login itself does not work.
- \`message\`: unless it signed in, word for word what the page showed.

If the app has no login, or it is broken, post \`blocked\` with \`{"accounts":[]}\`.`;

const screensAnswer = `Open each screen, wait until it has loaded, and take one screenshot of it. Do not create any records: the question is what is there already.

Answer in \`--notes\` with one JSON object, one entry per screen:
\`{"screens":[{"name":"Orders","route":"/orders","loaded":true,"hasData":false,"emptyByDesign":false,"missing":"orders","screenshot":"<artifactId>"}]}\`

- \`loaded\`: the screen shows itself, not an error, the login page, or an endless spinner.
- \`hasData\`: it lists or shows real records. Menus, headings, zero counters and "nothing here yet" are not data.
- \`emptyByDesign\`: true only for a screen that is normally empty, such as a trash folder.
- \`missing\`: for a screen without data, the records it needs, as a short noun ("orders"). For one that did not load, what it showed instead.
- \`screenshot\`: the artifact id. Pass every id with its own \`--screenshot\` too.

If you could not sign in, still report the screens you can reach without it. If there are none, post \`blocked\` with \`{"screens":[]}\`.`;

function screenSteps(candidates: readonly FeatureEntry[]): string {
  const listed = candidates.map((f) => `- ${f.name}: \`${f.route}\``).join('\n');
  if (candidates.length === 0) {
    return `Find the app's main screens in its own navigation, and report at most ${QA_READINESS_MAX_SCREENS}. Prefer the ones that list the main things the app is about (its orders, projects, customers) over settings, profiles and help pages. An app with a single screen has one.\n\n${screensAnswer}`;
  }
  const pick =
    candidates.length <= QA_READINESS_MAX_SCREENS
      ? 'Check every one of these screens:'
      : `Pick ${QA_READINESS_MAX_SCREENS} of these screens. Prefer the ones that list the main things the app is about over settings, profiles and help pages:`;
  return `${pick}\n\n${listed}\n\n${screensAnswer}`;
}

export const READINESS_SEED_NOTE = `### This is a readiness check

Nobody changed anything here. The question is whether this project can be tested at all: does the app let you in, and does it have data to look at. So:

- Answer every case in the JSON format each one describes, in \`--notes\`. A result without it is refused, and the error says what is wrong.
- The verdict is \`pass\` when everything in the case is fine and \`fail\` when anything is not. Report what you see either way; a \`fail\` is a useful answer.
- Post the sign-in result before you start on the screens.
- The section "Signing in" does not apply: do not call \`qa.sh login\`. Report sign-ins in \`--notes\`, as each case says.
- "Missing test data" under "What to do" does not apply: do not create records, and do not post \`missing_test_data\`. A screen without data is what this check looks for, so report it as \`"hasData":false\`.`;

/** Create the check's hidden, server-approved plan. */
export function createReadinessPlan(
  org: DbHandle,
  args: {
    projectId: string;
    startedBy: string | null;
    candidates: readonly FeatureEntry[];
    accounts: ReadinessAccounts;
  },
): { plan: QaPlanRow; cases: Record<QaReadinessCase, string> } {
  const { main, others } = args.accounts;
  const cases = {
    sign_in: randomUUID(),
    main_screens: randomUUID(),
    other_accounts: randomUUID(),
  };
  const plan = withDbHandle(org, () =>
    getDb().transaction(() => {
      const s = getStmts();
      const id = randomUUID();
      s.insertQaPlan.run(
        id,
        args.projectId,
        'QA readiness check',
        'Find out whether QA can sign in to this app and see data in it.',
        '',
        null,
        null,
        null,
        0,
        5,
        args.startedBy,
      );
      getDb().prepare(`UPDATE qa_plans SET kind = 'readiness' WHERE id = ?`).run(id);
      const add = (key: QaReadinessCase, at: number, title: string, steps: string, ok: string) => {
        s.insertQaCase.run(cases[key], id, at, title, steps, ok);
        getDb().prepare('UPDATE qa_cases SET covers = ? WHERE id = ?').run(key, cases[key]);
      };
      add(
        'sign_in',
        0,
        'Sign in',
        signInSteps(main),
        'The app has no login, or a test account stays signed in.',
      );
      add(
        'main_screens',
        1,
        'Main screens load and show data',
        screenSteps(args.candidates),
        'Every main screen loads and shows records.',
      );
      // Last, because it ends the main account's session.
      if (others.length > 0) {
        add(
          'other_accounts',
          2,
          'Other test accounts sign in',
          otherAccountsSteps(others),
          'Each of the accounts signs in.',
        );
      }
      return approveQaPlan(id, null, { byServer: true });
    })(),
  );
  open.set(plan.id, {
    routes: args.candidates.length ? new Set(args.candidates.map((f) => f.route!)) : null,
    accounts: args.accounts,
    evidence: new Map(),
    credentials: new Map(),
  });
  return { plan, cases };
}

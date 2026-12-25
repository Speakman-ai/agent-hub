/**
 * What the QA agent is asked during a readiness check, and how it answers.
 *
 * The check is a hidden QA plan of two cases: signing in, and the main screens.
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
import { previewBrowserSessionId, resolvePreviewDriveOrigin } from './preview/preview-react.js';
import { resolveSessionPreviewTarget } from './qa-run-preview-target.js';
import { collectSignInEvidence, type SignInEvidence } from './qa-sign-in-diagnosis.js';
import { approveQaPlan } from './qa-status.js';
import type { QaCaseRow, QaPlanRow, QaRunRow } from './types.js';

export const QA_READINESS_MAX_SCREENS = 6;

/** Stored in `qa_cases.covers`. */
export type QaReadinessCase = 'sign_in' | 'main_screens';

const text = (max: number) => z.string().trim().max(max);

export const SignInAnswerSchema = z.object({
  login: z.enum(['not_needed', 'signed_in', 'no_account', 'failed']),
  account: text(200).optional(),
  message: text(2_000).optional(),
});
export type SignInAnswer = z.infer<typeof SignInAnswerSchema>;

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
  evidence: Promise<SignInEvidence | null> | null;
}

/** Checks going on in this process, by plan id. */
const open = new Map<string, OpenCheck>();

export function closeReadinessPlan(planId: string): void {
  open.delete(planId);
}

/** What the browser had recorded when the agent last answered. */
export async function readinessEvidence(planId: string): Promise<SignInEvidence | null> {
  return (await open.get(planId)?.evidence) ?? null;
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
    return answer.value.login === 'failed' && !answer.value.message
      ? '--notes message: say word for word what the page showed when signing in failed'
      : null;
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
 * Read what the browser recorded, right after the agent posted a result and
 * before the run can end. Starts at once and never throws.
 */
export function noteReadinessAnswer(run: Pick<QaRunRow, 'plan_id' | 'session_id'>): void {
  const check = open.get(run.plan_id);
  if (!check || !run.session_id) return;
  const earlier = check.evidence;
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
    check.evidence = now.then((found) => found ?? earlier);
  } catch (err) {
    console.warn(`[qa-readiness] reading the browser of plan ${run.plan_id} failed:`, err);
  }
}

const SIGN_IN_STEPS = `1. Open \`/\`. See whether the app shows its content or asks for a login.
2. If it asks for one, sign in with an account listed under Environments, or with one the app itself shows on its sign-in page.
3. After signing in, open another page of the app and reload it. You are signed in only if the app still knows you.

Answer in \`--notes\` with one JSON object:
\`{"login":"signed_in","account":"<label>","message":""}\`

- \`login\` is \`not_needed\` when the app has no login, \`signed_in\` when step 3 worked, \`no_account\` when a login is needed and there is no account to use, and \`failed\` for anything else, including when the page does not open at all or you land back on the login page.
- \`message\`: for \`failed\`, word for word what the page showed.`;

const screensAnswer = `Open each screen, wait until it has loaded, and take one screenshot of it. Do not create any records: the question is what is there already.

Answer in \`--notes\` with one JSON object, one entry per screen:
\`{"screens":[{"name":"Orders","route":"/orders","loaded":true,"hasData":false,"emptyByDesign":false,"missing":"orders","screenshot":"<artifactId>"}]}\`

- \`loaded\`: the screen shows itself, not an error, the login page, or an endless spinner.
- \`hasData\`: it lists or shows real records. Menus, headings, zero counters and "nothing here yet" are not data.
- \`emptyByDesign\`: true only for a screen that is normally empty, such as a trash folder.
- \`missing\`: for a screen without data, the records it needs, as a short noun ("orders"). For one that did not load, what it showed instead.
- \`screenshot\`: the artifact id. Pass every id with its own \`--screenshot\` too.

If you could not sign in, still report the screens you can reach. If there are none, post \`blocked\` with \`{"screens":[]}\`.`;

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

- Answer both cases in the JSON format each one describes, in \`--notes\`. A result without it is refused, and the error says what is wrong.
- The verdict is \`pass\` when everything in the case is fine and \`fail\` when anything is not. Report what you see either way; a \`fail\` is a useful answer.
- Post the sign-in result before you start on the screens.
- "Missing test data" under "What to do" does not apply: do not create records, and do not post \`missing_test_data\`. A screen without data is what this check looks for, so report it as \`"hasData":false\`.`;

/** Create the check's hidden, server-approved plan. */
export function createReadinessPlan(
  org: DbHandle,
  args: { projectId: string; startedBy: string | null; candidates: readonly FeatureEntry[] },
): { plan: QaPlanRow; cases: Record<QaReadinessCase, string> } {
  const cases = { sign_in: randomUUID(), main_screens: randomUUID() };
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
        SIGN_IN_STEPS,
        'The app has no login, or a test account stays signed in.',
      );
      add(
        'main_screens',
        1,
        'Main screens load and show data',
        screenSteps(args.candidates),
        'Every main screen loads and shows records.',
      );
      return approveQaPlan(id, null, { byServer: true });
    })(),
  );
  open.set(plan.id, {
    routes: args.candidates.length ? new Set(args.candidates.map((f) => f.route!)) : null,
    evidence: null,
  });
  return { plan, cases };
}

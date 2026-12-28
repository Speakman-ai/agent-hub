/**
 * What a readiness check comes to: the result of each check in order, the next
 * step for each failure, and the level. Pure.
 */
import type { Project } from './types.js';
import type { PreviewConfig } from './deploy/deploy-preview-config.js';
import type { FinalizeQaBootFailure } from './finalize/qa-fix-findings.js';
import type {
  OtherAccountsAnswer,
  ReadinessAccounts,
  ScreensAnswer,
  SignInAnswer,
} from './qa-readiness-answers.js';
import { diagnoseSignIn, type SignInEvidence } from './qa-sign-in-diagnosis.js';
import {
  QA_READINESS_CHECK_IDS,
  type QaReadinessCheckId,
  type QaReadinessCheckResult,
  type QaReadinessLevel,
  type QaReadinessScreen,
} from '../shared/utils/qaReadiness.js';

const passed = (id: QaReadinessCheckId, detail: string): QaReadinessCheckResult => ({
  id,
  status: 'passed',
  detail,
  nextStep: null,
});
const skipped = (id: QaReadinessCheckId, detail: string): QaReadinessCheckResult => ({
  id,
  status: 'skipped',
  detail,
  nextStep: null,
});
const failed = (
  id: QaReadinessCheckId,
  detail: string,
  nextStep: string,
): QaReadinessCheckResult => ({ id, status: 'failed', detail, nextStep });

/** Every check, in order; what was not reached says so. */
function complete(
  checks: readonly QaReadinessCheckResult[],
  because: string,
): QaReadinessCheckResult[] {
  return QA_READINESS_CHECK_IDS.map(
    (id) =>
      checks.find((c) => c.id === id) ?? {
        id,
        status: 'not_checked',
        detail: because,
        nextStep: null,
      },
  );
}

const SEED_STEP_RE = /seed|fixture|sample|demo[-_ ]?data|load[-_ ]?data|restore|snapshot|import/i;

/** Names of the bring-up steps that load data, as they appear in the start log. */
export function seedStepNames(
  project: Pick<Project, 'prEnv'>,
  preview: Pick<PreviewConfig, 'steps'> | null,
): string[] {
  if (preview) {
    return preview.steps
      .filter((s) => SEED_STEP_RE.test(s.name) || SEED_STEP_RE.test(s.run))
      .map((s) => s.name);
  }
  return project.prEnv?.devServer?.seedCommand ? ['seed command'] : [];
}

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max).trimEnd()}...` : text;

/** The app did not start: level `none`. */
export function judgeBootFailure(
  boot: FinalizeQaBootFailure,
  seedSteps: readonly string[],
): QaReadinessCheckResult[] {
  const lines = boot.excerpt.length ? boot.excerpt : boot.tail;
  const said = clip(lines.slice(-3).join(' ').replace(/\s+/g, ' ').trim(), 400);
  const why = clip(boot.detail, 400);
  const log = said ? ` The log ends with: ${said}` : '';
  if (boot.step && seedSteps.includes(boot.step)) {
    return complete(
      [
        failed(
          'boot',
          `The app did not start, because loading the test data failed. ${why}`,
          'Fix the seed first. The app starts after it.',
        ),
        failed(
          'seed',
          `The step "${boot.step}" failed.${log}`,
          `Make "${boot.step}" work on an empty database, after the migrations.`,
        ),
      ],
      'The app did not start.',
    );
  }
  return complete(
    [
      failed(
        'boot',
        `The app did not start. ${why}${log}`,
        boot.step
          ? `Fix the step "${boot.step}" so that it works in a fresh checkout with an empty database.`
          : 'Fix the preview stack or dev-server config so that the app starts from a fresh checkout.',
      ),
    ],
    'The app did not start.',
  );
}

/** Nothing to boot, or a config that cannot be read: level `none`. */
export function judgeMissingEnvironment(
  detail: string,
  nextStep: string,
): QaReadinessCheckResult[] {
  return complete([failed('boot', detail, nextStep)], 'There was no app to look at.');
}

export interface QaReadinessFacts {
  seedSteps: readonly string[];
  /** A dev server without a seed command, so there is nothing to add records to yet. */
  needsSeedCommand: boolean;
  accounts: ReadinessAccounts;
  signIn: SignInAnswer | null;
  others: OtherAccountsAnswer | null;
  screens: ScreensAnswer | null;
  /** What the browser had recorded when the main account was tried. */
  evidence: SignInEvidence | null;
  /** The same, when the screens were opened. */
  screensEvidence: SignInEvidence | null;
}

const ACCOUNTS_PLACE = 'the Finalize QA test accounts';
const signedIn = (others: OtherAccountsAnswer | null) =>
  (others?.accounts ?? []).filter((a) => a.result === 'signed_in');

function judgeSignIn(facts: QaReadinessFacts, answer: SignInAnswer): QaReadinessCheckResult {
  const { main } = facts.accounts;
  switch (answer.login) {
    case 'not_needed':
      return skipped('sign_in', 'The app has no login.');
    case 'signed_in':
      return passed(
        'sign_in',
        main
          ? `Signed in as "${main.label}".`
          : answer.account
            ? `Signed in as ${answer.account}.`
            : 'A test account signed in.',
      );
    case 'no_account':
      return {
        ...failed(
          'sign_in',
          'The app asks for a login and there is no test account.',
          'Add a test account under "QA before push" on the Finalize CI page, and have the seed create the same login.',
        ),
        blocker: 'no_account',
      };
    case 'failed': {
      const { blocker, detail, nextStep } = diagnoseSignIn(facts.evidence, answer.message ?? null);
      const works = signedIn(facts.others).length > 0;
      return {
        ...failed(
          'sign_in',
          main ? `The main account "${main.label}" cannot sign in. ${detail}` : detail,
          works
            ? `${nextStep} Other accounts do sign in, so you can also mark one of them as the main account.`
            : nextStep,
        ),
        ...(blocker ? { blocker } : {}),
      };
    }
  }
}

/** Never fails: QA can test with the accounts that work. */
function judgeOthers(facts: QaReadinessFacts, answer: SignInAnswer): QaReadinessCheckResult | null {
  const { others: asked } = facts.accounts;
  if (asked.length === 0) return skipped('other_accounts', 'There are no other test accounts.');
  if (answer.login === 'not_needed') return skipped('other_accounts', 'The app has no login.');
  const seen = facts.others?.accounts ?? [];
  if (seen.length === 0) return null;
  const label = (id: string) => `"${asked.find((a) => a.id === id)?.label ?? id}"`;
  const bad = seen.filter((a) => a.result !== 'signed_in');
  if (bad.length === 0) {
    return passed(
      'other_accounts',
      `Tried ${seen.length}, and all signed in: ${seen.map((a) => label(a.id)).join(', ')}.`,
    );
  }
  return {
    id: 'other_accounts',
    status: 'warning',
    detail: `${bad.length} of ${seen.length} tried cannot sign in. ${bad
      .map((a) => `${label(a.id)}: "${clip((a.message ?? '').replace(/\s+/g, ' ').trim(), 200)}"`)
      .join('. ')}.`,
    nextStep: `Correct the username or password of ${bad.map((a) => label(a.id)).join(', ')} in ${ACCOUNTS_PLACE}, have the seed create ${bad.length === 1 ? 'it' : 'them'}, or remove what is no longer used.`,
  };
}

const names = (screens: readonly QaReadinessScreen[]) => screens.map((s) => s.name).join(', ');
const count = (n: number) => `${n} main screen${n === 1 ? '' : 's'}`;

function judgeScreens(
  screens: readonly QaReadinessScreen[],
  evidence: SignInEvidence | null,
): QaReadinessCheckResult {
  const broken = screens.filter((s) => !s.loaded);
  if (screens.length === 0) {
    return failed(
      'screens',
      'No main screen was found.',
      'Add the main screens, with their routes, to the feature map (.agent-hub/features.yaml).',
    );
  }
  if (broken.length === 0) {
    return passed('screens', `${count(screens.length)} loaded: ${names(screens)}.`);
  }
  const showed = broken.map((s) => `${s.name} (${s.route}) showed: ${s.missing}`).join('. ');
  // An app without a login can turn the browser away as well.
  const { blocker, detail, nextStep } = diagnoseSignIn(evidence, showed);
  if (blocker === 'allow_list') return { ...failed('screens', detail, nextStep), blocker };
  return failed(
    'screens',
    `Not every main screen loaded. ${showed}.`,
    `Fix ${broken.map((s) => `${s.name} (${s.route})`).join(', ')}, or correct the route in the feature map.`,
  );
}

function judgeData(
  screens: readonly QaReadinessScreen[],
  needsSeedCommand: boolean,
): QaReadinessCheckResult {
  const empty = screens.filter((s) => !s.hasData && !s.emptyByDesign);
  if (empty.length > 0) {
    return failed(
      'data',
      `Without data: ${names(empty)}.`,
      [
        ...empty.map(
          (s) =>
            `${s.name} is empty: add ${(s.missing ?? 'records').replace(/\.$/, '')} to the seed.`,
        ),
        ...(needsSeedCommand
          ? ['The dev server has no seed command yet: set one in its settings.']
          : []),
      ].join(' '),
    );
  }
  if (!screens.some((s) => s.hasData)) {
    return failed(
      'data',
      `The screens that were checked are empty on purpose: ${names(screens)}.`,
      'Add the screens that list the main things of the app to the feature map, and records for them to the seed.',
    );
  }
  return passed('data', `${count(screens.length)} checked, with data.`);
}

export type QaReadinessVerdict =
  | { kind: 'judged'; checks: QaReadinessCheckResult[]; screens: QaReadinessScreen[] }
  /** The agent did not say enough. */
  | { kind: 'incomplete' };

/** The app started. What the agent saw in it. */
export function judgeReadiness(facts: QaReadinessFacts): QaReadinessVerdict {
  if (!facts.signIn) return { kind: 'incomplete' };
  const checks: QaReadinessCheckResult[] = [
    passed('boot', 'The app started.'),
    facts.seedSteps.length > 0
      ? passed('seed', `Ran: ${facts.seedSteps.join(', ')}.`)
      : skipped('seed', 'No separate seed command. Data has to come from the app’s own start.'),
  ];
  const signIn = judgeSignIn(facts, facts.signIn);
  checks.push(signIn);
  const blockedBySignIn = signIn.status === 'failed';
  const others = judgeOthers(facts, facts.signIn);
  if (others) checks.push(others);
  else if (!blockedBySignIn) return { kind: 'incomplete' };
  const screens = (facts.screens?.screens ?? []).map(
    (s): QaReadinessScreen => ({
      name: s.name,
      route: s.route,
      loaded: s.loaded,
      hasData: s.loaded && s.hasData,
      emptyByDesign: s.emptyByDesign === true,
      missing: s.missing || null,
      screenshotArtifactId: s.screenshot ?? null,
    }),
  );
  const because = 'Signing in comes first.';
  // Behind a login that does not work, screens fail for that reason alone.
  if (blockedBySignIn) return { kind: 'judged', checks: complete(checks, because), screens };
  if (!facts.screens) return { kind: 'incomplete' };
  checks.push(judgeScreens(screens, facts.screensEvidence));
  const loaded = screens.filter((s) => s.loaded);
  if (loaded.length > 0) checks.push(judgeData(loaded, facts.needsSeedCommand));
  return { kind: 'judged', checks: complete(checks, 'No main screen loaded.'), screens };
}

export function readinessLevel(
  checks: readonly QaReadinessCheckResult[],
  productionLike: boolean,
): QaReadinessLevel {
  const boot = checks.find((c) => c.id === 'boot');
  if (boot?.status !== 'passed') return 'none';
  if (checks.some((c) => c.status === 'failed' || c.status === 'not_checked')) return 'app_runs';
  return productionLike ? 'production_like' : 'testable';
}

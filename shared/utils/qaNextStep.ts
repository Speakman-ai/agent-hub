/**
 * How far a project is with Finalize QA and the one thing to do next, for the
 * settings section and the QA page on web and mobile. The rules live in
 * `qaSetupView`; clients draw what it returns and carry out its actions.
 */
import {
  FINALIZE_QA_ENABLED_DEFAULT_MODE,
  finalizeQaMode,
  type FinalizeQaGap,
  type FinalizeQaMode,
  type FinalizeQaSettings,
  type FinalizeQaSetupWire,
} from './finalizeQa.js';
import {
  FINALIZE_QA_GAP_FIXES,
  FINALIZE_QA_MODE_OPTIONS,
  finalizeQaEnvironmentLine,
  finalizeQaSetupSummary,
  type FinalizeQaSetupPage,
} from './finalizeQaSettings.js';
import {
  QA_READINESS_CHECK_LABELS,
  QA_READINESS_LEVEL_LABELS,
  isQaTestable,
  qaReadinessGap,
  qaReadinessStatusLine,
  type QaReadinessCheck,
  type QaReadinessCheckResult,
  type QaReadinessScreen,
  type QaReadinessState,
  type QaReadinessStep,
} from './qaReadiness.js';
import { QA_SETUP_INTRO, qaTurnOnLine, type QaSetupLink, type QaSetupState } from './qaSetup.js';

/** What a button does. The client carries it out. */
export type QaSetupAction = { label: string } & (
  | { do: 'start_setup' }
  | { do: 'start_check' }
  | { do: 'cancel_check' }
  | { do: 'turn_on'; mode: Exclude<FinalizeQaMode, 'off'>; override: boolean }
  | { do: 'open_page'; page: FinalizeQaSetupPage }
  | { do: 'add_qa_agent' }
  | { do: 'open_session'; sessionId: string; agentId: string | null }
  /** Undo "QA does not apply", or cancel or dismiss a turn-on. */
  | { do: 'clear_setup' }
);

export type QaNextStepKind =
  | 'not_applicable'
  | 'checking'
  | 'merge_setup'
  | 'set_up'
  | 'fix_gap'
  | 'check'
  | 'check_again'
  | 'turn_on'
  | 'add_production_data'
  | 'done';

export interface QaNextStep {
  kind: QaNextStepKind;
  /** For one line, after "Next: ". Null when there is nothing to do. */
  short: string | null;
  text: string;
  /** What to do about it, when `text` only says what is wrong. */
  detail: string | null;
  /** Null when no button here does it, or this person may not. */
  button: QaSetupAction | null;
  /** The quieter ways and side steps. */
  others: QaSetupAction[];
}

export type QaStepState = 'done' | 'not_done' | 'not_checked';

export interface QaSetupStep {
  key: 'app_runs' | 'testable' | 'production_like';
  label: string;
  state: QaStepState;
  hint: string;
  /** Shown next to the label. */
  tag: string | null;
}

export interface QaSetupNotice {
  key: 'could_not_check' | 'out_of_date' | 'turn_on' | 'refused' | 'cannot_run';
  tone: 'info' | 'warn';
  text: string;
  actions: QaSetupAction[];
}

export interface QaSetupView {
  mode: FinalizeQaMode;
  /** "Testable (out of date)", or that it was never checked. */
  levelLine: string;
  steps: QaSetupStep[];
  next: QaNextStep;
  notices: QaSetupNotice[];
  /** Failed checks the next step does not already name. */
  failed: QaReadinessCheckResult[];
  /** Missing configuration the next step does not already name. */
  gaps: Array<FinalizeQaGap & { fixes: QaSetupAction[] }>;
  /** The finished check behind the level. */
  result: QaReadinessCheck | null;
  /** What the project's app is started with. Null while nothing is set up. */
  environmentLine: string | null;
  showDataSwitch: boolean;
  /** Test accounts can be what is missing, so they show once anything was tried. */
  showAccounts: boolean;
}

export interface QaSetupViewInput {
  settings: FinalizeQaSettings | null | undefined;
  readiness: QaReadinessState;
  config: FinalizeQaSetupWire;
  setup: QaSetupState;
  /** Whether this person may start guided setup and undo what it recorded. */
  mayStart: QaSetupLink['mayStart'];
  /** The mode the server just would not turn on. */
  refused?: FinalizeQaMode | null;
}

export const QA_PRODUCTION_DATA_HINT =
  'Migrations and screens then meet real volumes and odd values before a change ships. Use a copy of production data, or data generated at that scale.';
export const QA_PRODUCTION_DATA_SWITCH = 'This environment uses production-like data';
export const QA_PRODUCTION_DATA_SWITCH_HINT =
  'Turn this on when it is already true. It only records that fact: it does not add or change any data.';
export const QA_TURN_ON_ANYWAY_HINT =
  'If you turn it on anyway, expect runs without a QA result until this is fixed.';
export const QA_SETUP_ADMIN_HINT = 'An Admin can start the setup session.';

export const QA_STEP_STATE_LABELS: Record<QaStepState, string> = {
  done: 'Done',
  not_done: 'Not done',
  not_checked: 'Not checked yet',
};

function stepsOf({ settings, readiness: { level } }: QaSetupViewInput): QaSetupStep[] {
  const step = (
    key: QaSetupStep['key'],
    state: QaStepState,
    hint: string,
    tag: string | null = null,
  ): QaSetupStep => ({
    key,
    label: key === 'production_like' ? 'Production-like data' : QA_READINESS_LEVEL_LABELS[key],
    state,
    hint,
    tag,
  });
  const testable = isQaTestable(level);
  return [
    step(
      'app_runs',
      level === null ? 'not_checked' : level === 'none' ? 'not_done' : 'done',
      'The app starts from a fresh checkout.',
    ),
    step(
      'testable',
      // Nothing beyond the start is tried when the app does not start.
      testable ? 'done' : level === 'app_runs' ? 'not_done' : 'not_checked',
      'A test account can sign in and the main screens show data. This is enough to turn QA on.',
    ),
    step(
      'production_like',
      level === 'production_like'
        ? 'done'
        : level === null || settings?.productionLikeData
          ? 'not_checked'
          : 'not_done',
      QA_PRODUCTION_DATA_HINT,
      'Recommended, optional',
    ),
  ];
}

const CHECK: QaSetupAction = { do: 'start_check', label: 'Run readiness check' };
const CHECK_AGAIN: QaSetupAction = { do: 'start_check', label: 'Check again' };
const CHECK_STEPS: QaReadinessStep[] = ['setup', 'boot', 'test'];
/** Checks that ended for a reason that is not a fault in the machines. */
const NOT_INFRASTRUCTURE = ['setup_incomplete', 'environment_stopped'];

const fixesOf = (gap: FinalizeQaGap): QaSetupAction[] =>
  FINALIZE_QA_GAP_FIXES[gap.code].map((fix) =>
    'page' in fix
      ? { do: 'open_page', page: fix.page, label: fix.label }
      : { do: 'add_qa_agent', label: fix.label },
  );

const gapDetail = (gap: FinalizeQaGap, config: FinalizeQaSetupWire): string | null =>
  gap.code === 'preview_config_unreadable' ? config.configError : null;

/** The newest check that ended, when it ended without a result. */
function inconclusive({ lastAttempt, result }: QaReadinessState): QaReadinessCheck | null {
  return lastAttempt?.status === 'could_not_check' && lastAttempt.id !== result?.id
    ? lastAttempt
    : null;
}

/** The first rule that matches decides, so there is always exactly one next step. */
function nextStepOf(input: QaSetupViewInput): QaNextStep {
  const { settings, readiness, config, setup, mayStart, refused } = input;
  const { running, result, level, outOfDate } = readiness;
  const mode = finalizeQaMode(settings);
  const step = (
    kind: QaNextStepKind,
    short: string | null,
    text: string,
    rest: Partial<Pick<QaNextStep, 'detail' | 'button' | 'others'>> = {},
  ): QaNextStep => ({ kind, short, text, detail: null, button: null, others: [], ...rest });
  const guided = (label: string): QaSetupAction | null =>
    mayStart ? { do: 'start_setup', label } : null;

  if (setup.notApplicable && mode === 'off') {
    return step(
      'not_applicable',
      null,
      `QA does not apply to this project. ${setup.notApplicable.reason}`.trim(),
      { others: mayStart ? [{ do: 'clear_setup', label: 'It does apply' }] : [] },
    );
  }
  if (running) {
    const at = CHECK_STEPS.indexOf(running.step) + 1;
    return step(
      'checking',
      'wait for the readiness check',
      `${running.sessionId ? "Checking a session's changes" : 'Checking the project'}, step ${at} of ${CHECK_STEPS.length}. ${qaReadinessStatusLine(running)}`,
      {
        detail: 'This takes a few minutes. You can leave this page.',
        button: { do: 'cancel_check', label: 'Cancel check' },
      },
    );
  }
  const { turnOn } = setup;
  if (mode === 'off' && turnOn && turnOn.status !== 'failed') {
    return step('merge_setup', 'merge the setup changes', qaTurnOnLine(turnOn) ?? '', {
      button: turnOn.sessionName
        ? {
            do: 'open_session',
            label: 'Open session',
            sessionId: turnOn.sessionId,
            agentId: turnOn.agentId,
          }
        : null,
      others: mayStart ? [{ do: 'clear_setup', label: 'Do not turn it on' }] : [],
    });
  }

  const [gap] = config.gaps;
  if (gap?.code === 'no_environment') {
    return step('set_up', 'set up QA', gap.message, {
      detail: mayStart ? QA_SETUP_INTRO : QA_SETUP_ADMIN_HINT,
      button: guided('Set up QA'),
      others: fixesOf(gap),
    });
  }
  if (gap) {
    const [button = null, ...others] = fixesOf(gap);
    return step('fix_gap', 'fix what is missing', gap.message, {
      detail: gapDetail(gap, config),
      button,
      others,
    });
  }

  if (inconclusive(readiness)) {
    return step('check_again', 'check again', 'Run the readiness check again.', {
      button: CHECK_AGAIN,
    });
  }
  if (!result) {
    // With QA on, the setup is there and only the proof is missing.
    if (mode !== 'off') {
      return step('check', 'run the readiness check', qaReadinessGap(null)!.message, {
        button: CHECK,
      });
    }
    return step('set_up', 'set up QA', qaReadinessGap(null)!.message, {
      detail: mayStart ? QA_SETUP_INTRO : `${QA_SETUP_ADMIN_HINT} You can run the check yourself.`,
      button: guided('Set up QA'),
      others: [CHECK],
    });
  }
  if (outOfDate) {
    return step('check_again', 'check again', 'Check again to see where the project is now.', {
      button: CHECK_AGAIN,
    });
  }
  const failure = qaReadinessGap(result);
  if (failure) {
    const what = failure.check && QA_READINESS_CHECK_LABELS[failure.check];
    return step('fix_gap', what ? `fix "${what}"` : 'check again', failure.message, {
      detail: failure.nextStep,
      button: what ? guided('Fix it with an agent') : CHECK_AGAIN,
      others: what ? [CHECK_AGAIN] : [],
    });
  }
  if (mode === 'off') {
    const wanted = refused && refused !== 'off' ? refused : FINALIZE_QA_ENABLED_DEFAULT_MODE;
    const name = FINALIZE_QA_MODE_OPTIONS.find((o) => o.value === wanted)!;
    return step(
      'turn_on',
      `turn it on in ${name.label.toLowerCase()} mode`,
      'The project is ready. You can turn QA on now.',
      {
        detail: name.hint,
        button: {
          do: 'turn_on',
          label: `Turn on ${name.label.toLowerCase()} mode`,
          mode: wanted as Exclude<FinalizeQaMode, 'off'>,
          override: false,
        },
        others: [CHECK_AGAIN],
      },
    );
  }
  if (level !== 'production_like') {
    const page = config.environment === 'preview' ? 'deployments' : 'previews';
    return step(
      'add_production_data',
      'add production-like data (optional)',
      'QA is on and the project is testable. Production-like data is recommended next, and optional.',
      {
        detail:
          'If the environment already has it, turn on the switch above. Otherwise have its setup commands load it first.',
        button: {
          do: 'open_page',
          page,
          label: page === 'previews' ? 'Open Previews' : 'Open Deployments',
        },
        others: [CHECK_AGAIN],
      },
    );
  }
  return step(
    'done',
    null,
    'QA is on and tests with production-like data. Nothing is left to do.',
    {
      others: [CHECK_AGAIN],
    },
  );
}

function noticesOf(input: QaSetupViewInput, next: QaNextStep): QaSetupNotice[] {
  const { settings, readiness, config, setup, mayStart, refused } = input;
  const { result, level } = readiness;
  const mode = finalizeQaMode(settings);
  const notices: QaSetupNotice[] = [];

  const failedCheck = inconclusive(readiness);
  if (failedCheck && next.kind !== 'checking') {
    const { code = '', message = '' } = failedCheck.error ?? {};
    const why = NOT_INFRASTRUCTURE.includes(code)
      ? 'The last check did not finish.'
      : 'Could not check: an infrastructure problem stopped the last check. That says nothing about the project.';
    notices.push({
      key: 'could_not_check',
      tone: 'warn',
      text: [why, message, result ? 'The result shown here is from an earlier check.' : '']
        .filter(Boolean)
        .join(' '),
      actions: [],
    });
  }
  if (readiness.outOfDate) {
    const said = settings?.productionLikeData === true;
    // The one change that shows from here. The rest is a fingerprint.
    const known = isQaTestable(level) && said !== (level === 'production_like');
    notices.push({
      key: 'out_of_date',
      tone: 'warn',
      text: readiness.brokenLogins?.length
        ? `This result is out of date: a QA run could not sign in as ${readiness.brokenLogins
            .map((b) => `"${b.label}"`)
            .join(', ')} since. ${readiness.brokenLogins[0]!.detail}`.trim()
        : known
          ? `This result is out of date: "${QA_PRODUCTION_DATA_SWITCH}" was turned ${said ? 'on' : 'off'} since.`
          : 'This result is out of date: the environment, the seed, the test accounts or a setting changed since.',
      actions: [],
    });
  }
  if (mode === 'off' && setup.turnOn?.status === 'failed') {
    const { sessionId, sessionName, agentId } = setup.turnOn;
    notices.push({
      key: 'turn_on',
      tone: 'warn',
      text: qaTurnOnLine(setup.turnOn)!,
      actions: [
        ...(sessionName
          ? [{ do: 'open_session', label: 'Open session', sessionId, agentId } as const]
          : []),
        ...(mayStart ? [{ do: 'clear_setup', label: 'Dismiss' } as const] : []),
      ],
    });
  }
  const tried = !!result || !!failedCheck;
  const settled = next.kind === 'not_applicable' || next.kind === 'merge_setup';
  if (mode === 'off' && !readiness.canTurnOn && (refused || (tried && !settled))) {
    notices.push({
      key: 'refused',
      tone: refused ? 'warn' : 'info',
      text: `QA is still off, because the project has not passed the readiness check. ${QA_TURN_ON_ANYWAY_HINT}`,
      actions: [
        {
          do: 'turn_on',
          label: 'Turn on anyway',
          mode: refused && refused !== 'off' ? refused : 'advisory',
          override: true,
        },
      ],
    });
  }
  if (mode !== 'off' && config.gaps.length > 0) {
    notices.push({
      key: 'cannot_run',
      tone: 'warn',
      text: finalizeQaSetupSummary(config),
      actions: [],
    });
  }
  return notices;
}

export function qaSetupView(input: QaSetupViewInput): QaSetupView {
  const { settings, readiness, config, refused } = input;
  const { result, level, outOfDate } = readiness;
  const mode = finalizeQaMode(settings);
  const next = nextStepOf(input);
  const named = next.text;
  const failure = result && qaReadinessGap(result);
  return {
    mode,
    levelLine: level
      ? `${QA_READINESS_LEVEL_LABELS[level]}${outOfDate ? ' (out of date)' : ''}`
      : 'Not checked yet',
    steps: stepsOf(input),
    next,
    notices: noticesOf(input, next),
    failed: (result?.checks ?? []).filter(
      (c) =>
        c.status === 'warning' ||
        (c.status === 'failed' && !(failure?.check === c.id && named === failure.message)),
    ),
    gaps: config.gaps
      .filter((gap) => gap.message !== named)
      .map((gap) => ({ ...gap, fixes: fixesOf(gap) })),
    result,
    environmentLine: config.gaps.length === 0 ? finalizeQaEnvironmentLine(config) : null,
    showDataSwitch: !!config.environment || settings?.productionLikeData === true,
    showAccounts: mode !== 'off' || !!refused || !!readiness.lastAttempt,
  };
}

/** The QA page's one line. Null where QA does not apply. */
export function qaSetupSummaryLine(view: QaSetupView): string | null {
  if (view.next.kind === 'not_applicable') return null;
  const mode = FINALIZE_QA_MODE_OPTIONS.find((o) => o.value === view.mode)!.label;
  return [
    `QA before push: ${mode}`,
    `Level: ${view.levelLine}`,
    ...(view.next.short ? [`Next: ${view.next.short}`] : []),
  ].join(' · ');
}

/** What a screen the QA agent opened looked like, in a few words. */
export function qaScreenLine(screen: QaReadinessScreen): string {
  if (!screen.loaded) return `Did not load${screen.missing ? `: ${screen.missing}` : ''}`;
  if (screen.hasData) return 'Shows data';
  if (screen.emptyByDesign) return 'Empty on purpose';
  return `No data${screen.missing ? `: ${screen.missing}` : ''}`;
}

const SETUP_SKIP_CODES = ['no_environment', 'no_qa_agent', 'browser_tools_off'] as const;

/** Whether a Finalize run skipped QA because the project's setup is missing something. */
export function isQaSetupSkip(outcome: { status: string; reasonCode: string | null } | null) {
  return (
    outcome?.status === 'skipped' && SETUP_SKIP_CODES.some((code) => code === outcome.reasonCode)
  );
}

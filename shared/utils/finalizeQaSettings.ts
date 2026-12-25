/**
 * Copy and form helpers for the Finalize QA project settings, shared by
 * `FinalizeQaSection` on web and mobile.
 */
import {
  FINALIZE_QA_ENABLED_DEFAULT_MODE,
  FINALIZE_QA_LIMITS,
  finalizeQaLimit,
  isWithinFinalizeQaLimit,
  type FinalizeQaEnvironmentSource,
  type FinalizeQaGapCode,
  type FinalizeQaLimitKey,
  type FinalizeQaMode,
  type FinalizeQaSettings,
  type FinalizeQaSetupWire,
} from './finalizeQa';

export const FINALIZE_QA_INTRO =
  'After review and checks pass, Finalize starts the app at the commit being shipped and the QA agent tests it in a browser. What fails goes back to the session to be fixed.';

export const FINALIZE_QA_VS_RUN_QA =
  '"Run QA Tests" on a session is separate: it tests the deployed app after the change has merged. This tests the change before it merges.';

export const FINALIZE_QA_MERGE_QUEUE_NOTE =
  'If the GitHub branch uses a merge queue, merge its pull requests by hand while this is on.';

export const FINALIZE_QA_ACCOUNTS_HINT =
  'Logins for the copy of the app Finalize starts. Its passwords may differ from your deployed servers. Skip this if the app has no login, or shows a login on its sign-in page.';

export const FINALIZE_QA_MODE_OPTIONS: ReadonlyArray<{
  value: FinalizeQaMode;
  label: string;
  hint: string;
  suggested: boolean;
}> = [
  { value: 'off' as const, label: 'Off', hint: 'Finalize does not test the app.' },
  {
    value: 'advisory' as const,
    label: 'Advisory',
    hint: 'Failures go back to the agent to fix, but the push is never held back.',
  },
  {
    value: 'required' as const,
    label: 'Required',
    hint: 'Automatic push and merge wait until QA passes. A person can still push.',
  },
].map((option) => ({ ...option, suggested: option.value === FINALIZE_QA_ENABLED_DEFAULT_MODE }));

const LIMIT_COPY: Record<FinalizeQaLimitKey, { label: string; hint: string }> = {
  maxCases: { label: 'Test cases per run', hint: 'The most cases QA tests in one run.' },
  maxFixRounds: {
    label: 'Fix rounds',
    hint: 'How often failures go back to the agent. 0 only reports them.',
  },
  timeoutMinutes: {
    label: 'Time limit (minutes)',
    hint: 'Covers testing only, not starting the app.',
  },
};

export const FINALIZE_QA_LIMIT_FIELDS = (
  Object.keys(FINALIZE_QA_LIMITS) as FinalizeQaLimitKey[]
).map((key) => {
  const { min, max, default: fallback } = FINALIZE_QA_LIMITS[key];
  return { key, ...LIMIT_COPY[key], range: `From ${min} to ${max}, default ${fallback}` };
});

/** The three limits as typed text. */
export type FinalizeQaLimitsForm = Record<FinalizeQaLimitKey, string>;

export function finalizeQaLimitsForm(
  settings: FinalizeQaSettings | null | undefined,
): FinalizeQaLimitsForm {
  return {
    maxCases: String(finalizeQaLimit(settings, 'maxCases')),
    maxFixRounds: String(finalizeQaLimit(settings, 'maxFixRounds')),
    timeoutMinutes: String(finalizeQaLimit(settings, 'timeoutMinutes')),
  };
}

/** The changed limits as a `finalizeQa` patch, or the first problem with them. */
export function finalizeQaLimitsPatch(
  form: FinalizeQaLimitsForm,
  settings: FinalizeQaSettings | null | undefined,
): { patch: FinalizeQaSettings; error: string | null } {
  const patch: FinalizeQaSettings = {};
  for (const { key, label } of FINALIZE_QA_LIMIT_FIELDS) {
    const text = form[key].trim();
    const value = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!isWithinFinalizeQaLimit(key, value)) {
      const { min, max } = FINALIZE_QA_LIMITS[key];
      return { patch: {}, error: `${label} must be a whole number from ${min} to ${max}.` };
    }
    if (value !== finalizeQaLimit(settings, key)) patch[key] = value;
  }
  return { patch, error: null };
}

export function finalizeQaLimitsDirty(
  form: FinalizeQaLimitsForm,
  settings: FinalizeQaSettings | null | undefined,
): boolean {
  const stored = finalizeQaLimitsForm(settings);
  return FINALIZE_QA_LIMIT_FIELDS.some(({ key }) => form[key].trim() !== stored[key]);
}

const ENVIRONMENT_LABELS: Record<FinalizeQaEnvironmentSource, string> = {
  preview: 'the preview stack set up in Deployments',
  dev_server: 'the dev server set up in Previews',
};

/** One sentence on whether QA can run, and what a run does when it cannot. */
export function finalizeQaSetupSummary(setup: FinalizeQaSetupWire): string {
  const [gap] = setup.gaps;
  // Unlike the other gaps this is not a skip: the run counts as not verified.
  if (gap?.code === 'preview_config_unreadable') {
    return 'QA cannot run, so Finalize ends without a QA result. In required mode that holds back automatic push and merge.';
  }
  if (gap || !setup.environment) return 'QA cannot run yet, so Finalize skips it.';
  return `QA can run. It starts the app with ${ENVIRONMENT_LABELS[setup.environment]}.`;
}

/** What QA starts the app with, which says nothing about whether it starts. */
export function finalizeQaEnvironmentLine(setup: FinalizeQaSetupWire): string | null {
  if (!setup.environment) return null;
  const branch = setup.branch ? ` Its settings were read from ${setup.branch}.` : '';
  return `QA starts the app with ${ENVIRONMENT_LABELS[setup.environment]}.${branch}`;
}

/** A project page that fixes a setup gap. */
export type FinalizeQaSetupPage = 'previews' | 'deployments' | 'agents';

/**
 * How a person closes each gap: pages to open, or `add`, which the
 * setup status does in place because no page creates that agent.
 */
export const FINALIZE_QA_GAP_FIXES: Record<
  FinalizeQaGapCode,
  ReadonlyArray<{ label: string; page: FinalizeQaSetupPage } | { label: string; add: 'qa_agent' }>
> = {
  preview_config_unreadable: [{ label: 'Open Deployments', page: 'deployments' }],
  no_environment: [
    { label: 'Set up a dev server in Previews', page: 'previews' },
    { label: 'Add a preview stack in Deployments', page: 'deployments' },
  ],
  no_qa_agent: [{ label: 'Add QA agent', add: 'qa_agent' }],
  browser_tools_off: [{ label: 'Turn on browser tools in Agents', page: 'agents' }],
};

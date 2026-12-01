/**
 * Wire types and display helpers for release sweeps: the QA agent walking the
 * feature map against a deployed environment after each deploy. The server
 * owns the lifecycle (`server/qa-release-sweep.ts`); web and mobile render the
 * summary on the QA page and the settings in QA settings.
 */

export type QaReleaseSweepStatus = 'running' | 'finished' | 'cancelled' | 'failed';

export type QaReleaseSweepSkipReason =
  | 'feature_cap'
  | 'no_proof'
  | 'blocked'
  | 'token_budget'
  | 'cancelled'
  | 'not_reached';

export interface QaReleaseSweepSkipWire {
  featureId: string;
  name: string;
  reason: QaReleaseSweepSkipReason;
  detail?: string;
}

export interface QaReleaseSweepFeatureWire {
  featureId: string;
  name: string;
  caseId: string;
  verdict: 'pass' | 'fail' | 'needs_change' | 'blocked' | null;
  actual: string;
  screenshotArtifactIds: string[];
  findingCardId: string | null;
}

export interface QaReleaseSweepWire {
  id: string;
  projectId: string;
  environment: string;
  deploymentId: string;
  deploymentRef: string | null;
  targetUrl: string;
  status: QaReleaseSweepStatus;
  planId: string | null;
  runId: string | null;
  sessionId: string | null;
  featureTotal: number;
  featureCap: number;
  tokenBudget: number;
  tokensUsed: number;
  budgetExhausted: boolean;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  counts: { checked: number; passed: number; failed: number; skipped: number };
  features: QaReleaseSweepFeatureWire[];
  skipped: QaReleaseSweepSkipWire[];
}

export interface QaReleaseSweepTargetWire {
  environment: string;
  enabled: boolean;
  targetUrl: string;
}

export interface QaReleaseSweepSettingsWire {
  autoFix: boolean;
  featureCap: number;
  tokenBudget: number;
  targets: QaReleaseSweepTargetWire[];
  environments: string[];
}

export interface QaReleaseSweepSettingsInput {
  autoFix?: boolean;
  featureCap?: number;
  tokenBudget?: number;
  targets?: QaReleaseSweepTargetWire[];
}

export const QA_RELEASE_SWEEP_SKIP_LABELS: Record<QaReleaseSweepSkipReason, string> = {
  feature_cap: 'over the feature cap',
  no_proof: 'no proof in the feature map',
  blocked: 'blocked',
  token_budget: 'token budget ran out',
  cancelled: 'sweep cancelled',
  not_reached: 'not reached',
};

export const QA_RELEASE_SWEEP_STATUS_LABELS: Record<QaReleaseSweepStatus, string> = {
  running: 'Running',
  finished: 'Finished',
  cancelled: 'Cancelled',
  failed: 'Could not run',
};

/** "12 checked · 10 passed · 2 failed · 3 skipped". */
export function releaseSweepCountsText(sweep: Pick<QaReleaseSweepWire, 'counts'>): string {
  const { checked, passed, failed, skipped } = sweep.counts;
  return `${checked} checked · ${passed} passed · ${failed} failed · ${skipped} skipped`;
}

/** Short ref for display: a 40-char sha becomes its first 7 characters. */
export function shortDeployRef(ref: string | null): string | null {
  if (!ref) return null;
  return /^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 7) : ref;
}

/** "staging · abc1234" heading for a sweep row. */
export function releaseSweepHeading(
  sweep: Pick<QaReleaseSweepWire, 'environment' | 'deploymentRef'>,
): string {
  const ref = shortDeployRef(sweep.deploymentRef);
  return ref ? `${sweep.environment} · ${ref}` : sweep.environment;
}

/** One skipped feature as a line: "Wiki: token budget ran out". */
export function releaseSweepSkipText(skip: QaReleaseSweepSkipWire): string {
  const reason = QA_RELEASE_SWEEP_SKIP_LABELS[skip.reason] ?? skip.reason;
  return skip.detail ? `${skip.name}: ${reason} (${skip.detail})` : `${skip.name}: ${reason}`;
}

/** Failed features (fail / needs change), in run order. */
export function releaseSweepFailures(
  sweep: Pick<QaReleaseSweepWire, 'features'>,
): QaReleaseSweepFeatureWire[] {
  return sweep.features.filter((f) => f.verdict === 'fail' || f.verdict === 'needs_change');
}

/** Whole tokens text, e.g. 3000000 -> "3,000,000". */
export function formatTokens(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/**
 * Parse the settings form. Returns the input to send, or an error naming the
 * first bad field. Pure.
 */
export function parseReleaseSweepSettingsForm(form: {
  autoFix: boolean;
  featureCap: string;
  tokenBudget: string;
  targets: QaReleaseSweepTargetWire[];
}): { ok: true; input: Required<QaReleaseSweepSettingsInput> } | { ok: false; error: string } {
  const cap = Number(form.featureCap.trim());
  if (!Number.isInteger(cap) || cap < 1 || cap > 200) {
    return { ok: false, error: 'Feature cap must be a whole number from 1 to 200.' };
  }
  const budget = Number(form.tokenBudget.trim().replace(/[,_\s]/g, ''));
  if (!Number.isInteger(budget) || budget < 50_000 || budget > 100_000_000) {
    return { ok: false, error: 'Token budget must be a whole number from 50,000 to 100,000,000.' };
  }
  const targets = form.targets.map((t) => ({ ...t, targetUrl: t.targetUrl.trim() }));
  const missing = targets.find((t) => t.enabled && !t.targetUrl);
  if (missing) {
    return {
      ok: false,
      error: `Set a target URL for ${missing.environment} before turning it on.`,
    };
  }
  const badUrl = targets.find((t) => t.targetUrl && !/^https?:\/\/\S+$/i.test(t.targetUrl));
  if (badUrl) {
    return {
      ok: false,
      error: `Target URL for ${badUrl.environment} must start with http:// or https://.`,
    };
  }
  return {
    ok: true,
    input: { autoFix: form.autoFix, featureCap: cap, tokenBudget: budget, targets },
  };
}

/**
 * One editable row per known environment: saved targets first keep their
 * values, deploy environments without a row start off with no URL. Pure.
 */
export function releaseSweepTargetRows(
  settings: Pick<QaReleaseSweepSettingsWire, 'targets' | 'environments'>,
): QaReleaseSweepTargetWire[] {
  const byEnv = new Map(settings.targets.map((t) => [t.environment, t]));
  const names = [
    ...new Set([...settings.environments, ...settings.targets.map((t) => t.environment)]),
  ];
  return names
    .sort()
    .map((environment) => byEnv.get(environment) ?? { environment, enabled: false, targetUrl: '' });
}

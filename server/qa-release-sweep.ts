/**
 * Release sweep: after a successful deploy, the project's QA agent walks every
 * feature in the feature map (`.agent-hub/features.yaml`) against the deployed
 * target and checks its proof. Opt-in per deploy environment.
 *
 * The feature map is the plan. Each sweep generates a `release_sweep` QA plan
 * (one case per feature, `feature_id` set), approves it as the server, and
 * launches it through the normal run path, so results, screenshots, finding
 * cards, and the run summary all work as for any QA run. Sweep plans are hidden
 * from the plan list and refuse human edits, approval, and sign-off, so the
 * human plan flow is unchanged.
 *
 * Bounds: at most `feature_cap` features per sweep (the rest are reported as
 * skipped), and a token budget read from the run session's cumulative model
 * step tokens. The budget is checked on every model step while the agent
 * works, after each recorded result, and at turn end; once spent, the server
 * finishes the run, stops the session, and reports the features it did not
 * reach as skipped.
 *
 * Findings: `fileQaFindingCards` deduplicates sweep cards by feature id plus
 * environment against open cards from earlier sweeps. With the project's
 * sweep auto-fix on (off by default), new cards are assigned to the dev agent
 * through the usual qa-finding path, and Finalize decides what ships. The
 * sweep itself never pushes or merges anything.
 */
import { randomUUID } from 'crypto';
import { getDb, getStmts } from './db.js';
import { subscribeAllTurnEnds } from './finalize/turn-end.js';
import { featureToQaCase, type FeatureEntry } from '../shared/utils/featureMap.js';
import { loadFeatureMap } from './feature-map.js';
import { resolveAgentSpawnEngineAndModel } from './effective-model.js';
import { findProjectQaAgent } from './qa-authoring.js';
import { afterQaRunFinished, type QaRunFinishedDeps } from './qa-run-finished.js';
import { launchQaRun } from './qa-run-launch.js';
import { maybeArchiveQaRunSession } from './qa-run-session-archive.js';
import {
  QA_RELEASE_SWEEP_DEFAULT_FEATURE_CAP,
  QA_RELEASE_SWEEP_DEFAULT_TOKEN_BUDGET,
  QA_RELEASE_SWEEP_MAX_FEATURE_CAP,
  QA_RELEASE_SWEEP_MAX_TOKEN_BUDGET,
  QA_RELEASE_SWEEP_MIN_TOKEN_BUDGET,
  type QaReleaseSweepStatus,
} from './qa-schema.js';
import { approveQaPlan, cancelQaRun, finishQaRun } from './qa-status.js';
import { parseQaArtifactIds } from './qa-results.js';
import { getContextUsageSnapshot, onSessionStepTokens } from './session-context-usage.js';
import type { DeploymentRow, QaPlanRow, QaVerdict, RouteDeps } from './types.js';

export type ReleaseSweepDeps = QaRunFinishedDeps & Pick<RouteDeps, 'handleCancel'>;

export const RELEASE_SWEEP_SKIP_REASONS = [
  'feature_cap',
  'no_proof',
  'blocked',
  'token_budget',
  'cancelled',
  'not_reached',
] as const;
export type ReleaseSweepSkipReason = (typeof RELEASE_SWEEP_SKIP_REASONS)[number];

/** Why a feature was not checked, as shown in the sweep summary. */
export const RELEASE_SWEEP_SKIP_TEXT: Record<ReleaseSweepSkipReason, string> = {
  feature_cap: 'over the per-run feature cap',
  no_proof: 'the feature map gives no proof to check',
  blocked: 'the QA agent could not reach or run it',
  token_budget: 'the token budget ran out first',
  cancelled: 'the sweep was cancelled',
  not_reached: 'the run ended before the QA agent got to it',
};

/**
 * Engines whose stream reports each model step's usage with a request id
 * (`context_usage` with `stepId`), which the token budget is read from. A
 * sweep on any other engine would run unbounded, so it is refused.
 */
export const RELEASE_SWEEP_BUDGET_ENGINES: ReadonlySet<string> = new Set(['claude-code']);

/** A sweep that has not recorded a result for this long after its turn ended is finished. */
export const RELEASE_SWEEP_IDLE_FINISH_MS = 2 * 60_000;
/** Deploy broadcasts older than this do not start a sweep (a replay, not a release). */
export const RELEASE_SWEEP_MAX_DEPLOY_AGE_MS = 60 * 60_000;

export class ReleaseSweepError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 409,
    public readonly code: string,
  ) {
    super(message);
  }
}

// ── Settings ──────────────────────────────────────────────────────────────

export interface ReleaseSweepTargetView {
  environment: string;
  enabled: boolean;
  targetUrl: string;
}

export interface ReleaseSweepSettingsView {
  autoFix: boolean;
  featureCap: number;
  tokenBudget: number;
  targets: ReleaseSweepTargetView[];
  /** Deploy environments the project knows, for the settings picker. */
  environments: string[];
}

export interface ReleaseSweepSettingsPatch {
  autoFix?: boolean;
  featureCap?: number;
  tokenBudget?: number;
  /** Upserts by environment; environments left out keep their row. */
  targets?: ReleaseSweepTargetView[];
}

interface SettingsRow {
  auto_fix: 0 | 1;
  feature_cap: number;
  token_budget: number;
}

interface TargetRow {
  environment: string;
  enabled: 0 | 1;
  target_url: string;
}

function settingsRow(projectId: string): SettingsRow {
  return (
    (getDb()
      .prepare(
        'SELECT auto_fix, feature_cap, token_budget FROM qa_release_sweep_settings WHERE project_id = ?',
      )
      .get(projectId) as SettingsRow | undefined) ?? {
      auto_fix: 0,
      feature_cap: QA_RELEASE_SWEEP_DEFAULT_FEATURE_CAP,
      token_budget: QA_RELEASE_SWEEP_DEFAULT_TOKEN_BUDGET,
    }
  );
}

function targetRows(projectId: string): TargetRow[] {
  return getDb()
    .prepare(
      `SELECT environment, enabled, target_url FROM qa_release_sweep_targets
        WHERE project_id = ? ORDER BY environment`,
    )
    .all(projectId) as TargetRow[];
}

export function getReleaseSweepTarget(
  projectId: string,
  environment: string,
): ReleaseSweepTargetView | null {
  const row = getDb()
    .prepare(
      `SELECT environment, enabled, target_url FROM qa_release_sweep_targets
        WHERE project_id = ? AND environment = ?`,
    )
    .get(projectId, environment) as TargetRow | undefined;
  return row
    ? { environment: row.environment, enabled: row.enabled === 1, targetUrl: row.target_url }
    : null;
}

export function getReleaseSweepSettings(projectId: string): ReleaseSweepSettingsView {
  const s = settingsRow(projectId);
  const targets = targetRows(projectId).map((t) => ({
    environment: t.environment,
    enabled: t.enabled === 1,
    targetUrl: t.target_url,
  }));
  const deployEnvs = (
    getDb()
      .prepare('SELECT name FROM deployment_environments WHERE project_id = ? ORDER BY name')
      .all(projectId) as Array<{ name: string }>
  ).map((r) => r.name);
  const environments = [...new Set([...deployEnvs, ...targets.map((t) => t.environment)])].sort();
  return {
    autoFix: s.auto_fix === 1,
    featureCap: s.feature_cap,
    tokenBudget: s.token_budget,
    targets,
    environments,
  };
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function updateReleaseSweepSettings(
  projectId: string,
  patch: ReleaseSweepSettingsPatch,
): ReleaseSweepSettingsView {
  const cur = settingsRow(projectId);
  const featureCap = patch.featureCap ?? cur.feature_cap;
  const tokenBudget = patch.tokenBudget ?? cur.token_budget;
  if (
    !Number.isInteger(featureCap) ||
    featureCap < 1 ||
    featureCap > QA_RELEASE_SWEEP_MAX_FEATURE_CAP
  ) {
    throw new ReleaseSweepError(
      `featureCap must be a whole number from 1 to ${QA_RELEASE_SWEEP_MAX_FEATURE_CAP}`,
      400,
      'invalid_feature_cap',
    );
  }
  if (
    !Number.isInteger(tokenBudget) ||
    tokenBudget < QA_RELEASE_SWEEP_MIN_TOKEN_BUDGET ||
    tokenBudget > QA_RELEASE_SWEEP_MAX_TOKEN_BUDGET
  ) {
    throw new ReleaseSweepError(
      `tokenBudget must be a whole number from ${QA_RELEASE_SWEEP_MIN_TOKEN_BUDGET} to ${QA_RELEASE_SWEEP_MAX_TOKEN_BUDGET}`,
      400,
      'invalid_token_budget',
    );
  }
  const targets = (patch.targets ?? []).map((t) => ({
    environment: t.environment.trim(),
    enabled: t.enabled,
    targetUrl: t.targetUrl.trim(),
  }));
  for (const t of targets) {
    if (!t.environment) {
      throw new ReleaseSweepError('Every target needs an environment', 400, 'invalid_target');
    }
    if (t.targetUrl && !isHttpUrl(t.targetUrl)) {
      throw new ReleaseSweepError(
        `Target URL for ${t.environment} must be an http(s) URL`,
        400,
        'invalid_target_url',
      );
    }
    if (t.enabled && !t.targetUrl) {
      throw new ReleaseSweepError(
        `Set a target URL before turning on the sweep for ${t.environment}`,
        400,
        'target_url_required',
      );
    }
  }
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO qa_release_sweep_settings (project_id, auto_fix, feature_cap, token_budget, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(project_id) DO UPDATE SET auto_fix = excluded.auto_fix,
         feature_cap = excluded.feature_cap, token_budget = excluded.token_budget,
         updated_at = excluded.updated_at`,
    ).run(
      projectId,
      patch.autoFix === undefined ? cur.auto_fix : patch.autoFix ? 1 : 0,
      featureCap,
      tokenBudget,
    );
    const upsert = db.prepare(
      `INSERT INTO qa_release_sweep_targets (project_id, environment, enabled, target_url, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(project_id, environment) DO UPDATE SET enabled = excluded.enabled,
         target_url = excluded.target_url, updated_at = excluded.updated_at`,
    );
    for (const t of targets) upsert.run(projectId, t.environment, t.enabled ? 1 : 0, t.targetUrl);
  })();
  return getReleaseSweepSettings(projectId);
}

// ── Planning ──────────────────────────────────────────────────────────────

export interface ReleaseSweepSkip {
  featureId: string;
  name: string;
  reason: ReleaseSweepSkipReason;
  /** Free text, e.g. what the agent saw on a blocked feature. */
  detail?: string;
}

/**
 * Which features a sweep checks, in map order: features with no proof cannot
 * be checked, and features past the cap wait for the next sweep. Pure.
 */
export function planReleaseSweepFeatures(
  features: readonly FeatureEntry[],
  featureCap: number,
): { included: FeatureEntry[]; skipped: ReleaseSweepSkip[] } {
  const included: FeatureEntry[] = [];
  const skipped: ReleaseSweepSkip[] = [];
  for (const f of features) {
    if (!f.proof.some((p) => p.trim())) {
      skipped.push({ featureId: f.id, name: f.name, reason: 'no_proof' });
    } else if (included.length >= featureCap) {
      skipped.push({ featureId: f.id, name: f.name, reason: 'feature_cap' });
    } else {
      included.push(f);
    }
  }
  return { included, skipped };
}

/** Extra seed instructions for a sweep run. Pure. */
export function buildReleaseSweepSeedNote(args: {
  environment: string;
  ref: string | null;
  tokenBudget: number;
  featureCount: number;
}): string {
  return [
    '### Release sweep',
    '',
    `This run is a release sweep after ${args.ref ? `deploy \`${args.ref}\`` : 'a deploy'} to **${args.environment}**. Nobody wrote these cases: each one is a feature from the project's feature map, its steps are how a user reaches it, and its Expected is the feature's proof.`,
    '',
    `- Use the deployed app the way a user would and check the proof there. Take one screenshot per feature that shows the proof holding or failing, upload it, and attach it to that feature's result.`,
    `- A feature you cannot reach or run (login wall, missing data, an error page before the feature) is \`blocked\`, with the reason in \`--actual\`.`,
    `- Token budget: about ${args.tokenBudget.toLocaleString('en-US')} tokens for all ${args.featureCount} feature(s). The server stops the run once it is spent and reports the features you did not reach, so work through the cases in order and keep each one short.`,
  ].join('\n');
}

// ── Records ───────────────────────────────────────────────────────────────

export interface ReleaseSweepRow {
  id: string;
  project_id: string;
  environment: string;
  deployment_id: string;
  deployment_ref: string | null;
  target_url: string;
  status: QaReleaseSweepStatus;
  plan_id: string | null;
  run_id: string | null;
  feature_total: number;
  feature_cap: number;
  token_budget: number;
  tokens_used: number;
  budget_exhausted: 0 | 1;
  skipped: string;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface ReleaseSweepFeatureView {
  featureId: string;
  name: string;
  caseId: string;
  verdict: QaVerdict | null;
  actual: string;
  screenshotArtifactIds: string[];
  findingCardId: string | null;
}

export interface ReleaseSweepView {
  id: string;
  projectId: string;
  environment: string;
  deploymentId: string;
  deploymentRef: string | null;
  targetUrl: string;
  status: QaReleaseSweepStatus;
  planId: string | null;
  runId: string | null;
  /** The run session; screenshots are its artifacts. */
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
  /** Features the run covered, in run order, with their verdicts so far. */
  features: ReleaseSweepFeatureView[];
  /** Every feature not checked, and why. */
  skipped: ReleaseSweepSkip[];
}

function parseSkipped(raw: string): ReleaseSweepSkip[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as ReleaseSweepSkip[]) : [];
  } catch {
    return [];
  }
}

function getSweep(id: string): ReleaseSweepRow | null {
  return (
    (getDb().prepare('SELECT * FROM qa_release_sweeps WHERE id = ?').get(id) as
      | ReleaseSweepRow
      | undefined) ?? null
  );
}

export function getReleaseSweepByRun(runId: string): ReleaseSweepRow | null {
  return (
    (getDb().prepare('SELECT * FROM qa_release_sweeps WHERE run_id = ?').get(runId) as
      | ReleaseSweepRow
      | undefined) ?? null
  );
}

/** Summary of one sweep, derived from its run's results. */
export function serializeReleaseSweep(row: ReleaseSweepRow): ReleaseSweepView {
  const s = getStmts();
  const run = row.run_id ? s.getQaRun.get(row.run_id) : undefined;
  const cases = row.plan_id ? s.listQaCasesByPlan.all(row.plan_id) : [];
  const results = new Map(run ? s.listQaResultsByRun.all(run.id).map((r) => [r.case_id, r]) : []);
  const features: ReleaseSweepFeatureView[] = cases.map((c) => {
    const r = results.get(c.id);
    return {
      featureId: c.feature_id ?? c.id,
      name: c.title,
      caseId: c.id,
      verdict: r?.verdict ?? null,
      actual: r?.actual ?? '',
      screenshotArtifactIds: r ? parseQaArtifactIds(r.screenshot_artifact_ids) : [],
      findingCardId: r?.finding_card_id ?? null,
    };
  });
  const ended = row.status !== 'running';
  const missingReason: ReleaseSweepSkipReason =
    row.budget_exhausted === 1
      ? 'token_budget'
      : row.status === 'cancelled'
        ? 'cancelled'
        : 'not_reached';
  const skipped = [...parseSkipped(row.skipped)];
  for (const f of features) {
    if (f.verdict === 'blocked') {
      skipped.push({
        featureId: f.featureId,
        name: f.name,
        reason: 'blocked',
        ...(f.actual.trim() ? { detail: f.actual.trim() } : {}),
      });
    } else if (f.verdict === null && ended) {
      skipped.push({ featureId: f.featureId, name: f.name, reason: missingReason });
    }
  }
  const passed = features.filter((f) => f.verdict === 'pass').length;
  const failed = features.filter(
    (f) => f.verdict === 'fail' || f.verdict === 'needs_change',
  ).length;
  return {
    id: row.id,
    projectId: row.project_id,
    environment: row.environment,
    deploymentId: row.deployment_id,
    deploymentRef: row.deployment_ref,
    targetUrl: row.target_url,
    status: row.status,
    planId: row.plan_id,
    runId: row.run_id,
    sessionId: run?.session_id ?? null,
    featureTotal: row.feature_total,
    featureCap: row.feature_cap,
    tokenBudget: row.token_budget,
    tokensUsed: row.tokens_used,
    budgetExhausted: row.budget_exhausted === 1,
    error: row.error,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    counts: { checked: passed + failed, passed, failed, skipped: skipped.length },
    features,
    skipped,
  };
}

export function listReleaseSweeps(projectId: string, limit = 10): ReleaseSweepView[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM qa_release_sweeps WHERE project_id = ?
          ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(projectId, Math.max(1, Math.min(limit, 50))) as ReleaseSweepRow[]
  ).map(serializeReleaseSweep);
}

function broadcastSweep(
  deps: Pick<ReleaseSweepDeps, 'broadcast'>,
  row: ReleaseSweepRow,
  action: string,
) {
  deps.broadcast({
    type: 'qa_update',
    projectId: row.project_id,
    planId: row.plan_id,
    action,
    sweepId: row.id,
  });
}

function failSweep(
  deps: Pick<ReleaseSweepDeps, 'broadcast'>,
  id: string,
  error: string,
  skipped?: ReleaseSweepSkip[],
): ReleaseSweepRow {
  getDb()
    .prepare(
      `UPDATE qa_release_sweeps SET status = 'failed', error = ?, finished_at = datetime('now'),
         skipped = COALESCE(?, skipped)
        WHERE id = ?`,
    )
    .run(error, skipped ? JSON.stringify(skipped) : null, id);
  const row = getSweep(id)!;
  broadcastSweep(deps, row, 'sweep_finished');
  return row;
}

// ── Start ─────────────────────────────────────────────────────────────────

export type ReleaseSweepDeployment = Pick<
  DeploymentRow,
  'id' | 'project_id' | 'environment' | 'ref' | 'triggered_by'
>;

/**
 * Start a sweep for a deployment. Returns null when the environment is not
 * opted in or the deployment already started one; otherwise the sweep row,
 * which is `failed` with an `error` when it could not run (no QA agent, no
 * feature map, the run would not launch). Never throws for those.
 */
export async function startReleaseSweep(
  deps: ReleaseSweepDeps,
  deployment: ReleaseSweepDeployment,
): Promise<ReleaseSweepRow | null> {
  const projectId = deployment.project_id;
  const target = getReleaseSweepTarget(projectId, deployment.environment);
  if (!target?.enabled || !target.targetUrl) return null;
  const project = deps.findProject(projectId);
  if (!project) return null;
  const settings = settingsRow(projectId);

  const id = randomUUID();
  const inserted = getDb()
    .prepare(
      `INSERT OR IGNORE INTO qa_release_sweeps
         (id, project_id, environment, deployment_id, deployment_ref, target_url, feature_cap, token_budget)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      projectId,
      deployment.environment,
      deployment.id,
      deployment.ref || null,
      target.targetUrl,
      settings.feature_cap,
      settings.token_budget,
    );
  if (inserted.changes === 0) return null;
  broadcastSweep(deps, getSweep(id)!, 'sweep_started');

  try {
    const qaAgent = findProjectQaAgent(project);
    if (!qaAgent) {
      return failSweep(deps, id, 'This project has no QA agent. Add an agent with the qa role.');
    }
    const { engine } = resolveAgentSpawnEngineAndModel(
      deps.config,
      qaAgent,
      deployment.triggered_by,
    );
    if (!RELEASE_SWEEP_BUDGET_ENGINES.has(engine)) {
      return failSweep(
        deps,
        id,
        `The QA agent runs on ${engine}, which does not report per-step token usage, so the sweep's token budget cannot be enforced. Set the QA agent's engine to Claude Code to run release sweeps.`,
      );
    }
    if (!project.cwd) {
      return failSweep(
        deps,
        id,
        'The project has no checkout, so there is no feature map to walk.',
      );
    }
    const loaded = await loadFeatureMap(project.cwd);
    if (!loaded.exists) {
      return failSweep(deps, id, 'The project has no feature map (.agent-hub/features.yaml).');
    }
    if (!loaded.map) {
      return failSweep(
        deps,
        id,
        `The feature map is invalid: ${loaded.error?.message ?? 'unknown error'}`,
      );
    }
    const features = loaded.map.features;
    const { included, skipped } = planReleaseSweepFeatures(features, settings.feature_cap);
    getDb()
      .prepare('UPDATE qa_release_sweeps SET feature_total = ?, skipped = ? WHERE id = ?')
      .run(features.length, JSON.stringify(skipped), id);
    if (included.length === 0) {
      return failSweep(deps, id, 'No feature in the map has proof to check.');
    }

    const plan = createSweepPlan({
      projectId,
      environment: deployment.environment,
      targetUrl: target.targetUrl,
      ref: deployment.ref || null,
      autoFix: settings.auto_fix === 1,
      createdBy: deployment.triggered_by,
      features: included,
    });
    getDb().prepare('UPDATE qa_release_sweeps SET plan_id = ? WHERE id = ?').run(plan.id, id);

    const result = await launchQaRun(deps, plan, {
      scope: 'full',
      startedBy: null,
      ownerUserId: deployment.triggered_by,
      seedNote: buildReleaseSweepSeedNote({
        environment: deployment.environment,
        ref: deployment.ref || null,
        tokenBudget: settings.token_budget,
        featureCount: included.length,
      }),
      // Linked before the agent is dispatched: the run's result, turn-end,
      // budget, and finish hooks find the sweep through its run id.
      onRunCreated: (run) => {
        getDb().prepare('UPDATE qa_release_sweeps SET run_id = ? WHERE id = ?').run(run.id, id);
      },
    });
    if (!result.ok) {
      if (result.runId) {
        getDb()
          .prepare('UPDATE qa_release_sweeps SET run_id = ? WHERE id = ?')
          .run(result.runId, id);
      }
      return failSweep(deps, id, result.error);
    }
    getDb().prepare('UPDATE qa_release_sweeps SET run_id = ? WHERE id = ?').run(result.run.id, id);
    reconcileSweepAfterLaunch(deps, result.run.id);
    const row = getSweep(id)!;
    if (row.status === 'running') broadcastSweep(deps, row, 'sweep_started');
    return row;
  } catch (e) {
    console.error(`[qa] release sweep ${id} failed to start:`, e);
    return failSweep(deps, id, e instanceof Error ? e.message : String(e));
  }
}

/** The generated, server-approved plan a sweep runs. */
function createSweepPlan(args: {
  projectId: string;
  environment: string;
  targetUrl: string;
  ref: string | null;
  autoFix: boolean;
  createdBy: string | null;
  features: FeatureEntry[];
}): QaPlanRow {
  const s = getStmts();
  const db = getDb();
  const planId = randomUUID();
  const date = new Date().toISOString().slice(0, 16).replace('T', ' ');
  db.transaction(() => {
    s.insertQaPlan.run(
      planId,
      args.projectId,
      `Release sweep: ${args.environment} ${date} UTC`,
      `Check every mapped feature's proof on ${args.environment} after ${args.ref ? `deploy ${args.ref}` : 'a deploy'}.`,
      args.targetUrl,
      null,
      null,
      args.environment,
      0,
      1,
      args.createdBy,
    );
    db.prepare(`UPDATE qa_plans SET kind = 'release_sweep', auto_fix = ? WHERE id = ?`).run(
      args.autoFix ? 1 : 0,
      planId,
    );
    const setFeature = db.prepare('UPDATE qa_cases SET feature_id = ? WHERE id = ?');
    args.features.forEach((f, i) => {
      const draft = featureToQaCase(f);
      const caseId = randomUUID();
      s.insertQaCase.run(caseId, planId, i, draft.title, draft.steps, draft.expected);
      setFeature.run(f.id, caseId);
    });
  })();
  return approveQaPlan(planId, null, { byServer: true });
}

// ── Budget and end of run ─────────────────────────────────────────────────

/** Tokens the run session has spent so far (cumulative model-step context). */
export function releaseSweepTokensUsed(sessionId: string | null): number {
  if (!sessionId) return 0;
  return getContextUsageSnapshot(getDb(), sessionId)?.stepTokensTotal ?? 0;
}

function finishSweepRun(deps: ReleaseSweepDeps, runId: string, stopSession: boolean): void {
  const s = getStmts();
  const run = s.getQaRun.get(runId);
  if (!run || run.status !== 'running') return;
  const plan = s.getQaPlan.get(run.plan_id);
  if (!plan) return;
  const finished = finishQaRun(runId);
  deps.broadcast({
    type: 'qa_update',
    projectId: plan.project_id,
    planId: plan.id,
    action: 'run_finished',
    runId,
  });
  if (finished.session_id) {
    if (stopSession) deps.handleCancel?.(finished.session_id);
    else
      maybeArchiveQaRunSession(
        { stmts: s, broadcast: deps.broadcast },
        { sessionId: finished.session_id },
      );
  }
  afterQaRunFinished(deps, plan, runId);
}

/**
 * Record the sweep's spend and finish its run once the budget is spent.
 * Returns true when this call ended the run. No-op for non-sweep runs.
 */
export function enforceReleaseSweepBudget(deps: ReleaseSweepDeps, runId: string): boolean {
  const sweep = getReleaseSweepByRun(runId);
  if (!sweep || sweep.status !== 'running') return false;
  const run = getStmts().getQaRun.get(runId);
  if (!run || run.status !== 'running') return false;
  const used = releaseSweepTokensUsed(run.session_id);
  getDb().prepare('UPDATE qa_release_sweeps SET tokens_used = ? WHERE id = ?').run(used, sweep.id);
  if (used < sweep.token_budget) return false;
  getDb().prepare('UPDATE qa_release_sweeps SET budget_exhausted = 1 WHERE id = ?').run(sweep.id);
  finishSweepRun(deps, runId, true);
  return true;
}

/**
 * The agent may have worked, or even finished the run, while the launcher was
 * still settling. Close the sweep if its run already ended, otherwise record
 * the spend so far and apply the budget.
 */
function reconcileSweepAfterLaunch(deps: ReleaseSweepDeps, runId: string): void {
  const run = getStmts().getQaRun.get(runId);
  if (!run) return;
  if (run.status === 'queued' || run.status === 'running') {
    enforceReleaseSweepBudget(deps, runId);
  } else {
    noteReleaseSweepRunEnded(deps, runId);
  }
}

/** The sweep's run ended (finished or cancelled): close the sweep. Never throws. */
export function noteReleaseSweepRunEnded(
  deps: Pick<ReleaseSweepDeps, 'broadcast'>,
  runId: string,
): void {
  try {
    const sweep = getReleaseSweepByRun(runId);
    if (!sweep || sweep.status !== 'running') return;
    const run = getStmts().getQaRun.get(runId);
    if (!run || run.status === 'queued' || run.status === 'running') return;
    getDb()
      .prepare(
        `UPDATE qa_release_sweeps SET status = ?, tokens_used = MAX(tokens_used, ?),
           finished_at = datetime('now')
          WHERE id = ? AND status = 'running'`,
      )
      .run(
        run.status === 'cancelled' ? 'cancelled' : 'finished',
        releaseSweepTokensUsed(run.session_id),
        sweep.id,
      );
    broadcastSweep(deps, getSweep(sweep.id)!, 'sweep_finished');
  } catch (e) {
    console.error(`[qa] closing release sweep for run ${runId} failed:`, e);
  }
}

export type ReleaseSweepBootOutcome =
  | 'launch_abandoned'
  | 'run_ended'
  | 'run_finished'
  | 'run_cancelled';

/**
 * Close every sweep a previous process left `running`. A restart kills the
 * QA session and the in-memory launch and budget hooks, and a running row
 * blocks manual starts for its environment, so nothing may stay open:
 *   - no run yet: the launch never finished, so the sweep fails;
 *   - run already ended (or deleted): the sweep is closed from the run;
 *   - run still queued: its session was never seeded, so it is cancelled;
 *   - run still running: its agent is gone, so the run is finished with the
 *     results it has (findings are filed) and the rest are reported as not
 *     reached.
 * Call once at boot, before any sweep can start in this process.
 */
export function reconcileReleaseSweepsOnBoot(
  deps: ReleaseSweepDeps,
): Array<{ sweepId: string; outcome: ReleaseSweepBootOutcome }> {
  const out: Array<{ sweepId: string; outcome: ReleaseSweepBootOutcome }> = [];
  const rows = getDb()
    .prepare(`SELECT * FROM qa_release_sweeps WHERE status = 'running'`)
    .all() as ReleaseSweepRow[];
  for (const row of rows) {
    try {
      const run = row.run_id ? getStmts().getQaRun.get(row.run_id) : undefined;
      if (!row.run_id || !run) {
        failSweep(
          deps,
          row.id,
          row.run_id
            ? "The sweep's QA run no longer exists."
            : "The server restarted before the sweep's QA run launched.",
        );
        out.push({ sweepId: row.id, outcome: 'launch_abandoned' });
      } else if (run.status === 'queued') {
        cancelQaRun(run.id);
        noteReleaseSweepRunEnded(deps, run.id);
        out.push({ sweepId: row.id, outcome: 'run_cancelled' });
      } else if (run.status === 'running') {
        finishSweepRun(deps, run.id, false);
        out.push({ sweepId: row.id, outcome: 'run_finished' });
      } else {
        noteReleaseSweepRunEnded(deps, run.id);
        out.push({ sweepId: row.id, outcome: 'run_ended' });
      }
    } catch (e) {
      console.error(`[qa] release sweep ${row.id} boot reconcile failed:`, e);
    }
  }
  return out;
}

const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

function latestMessageId(sessionId: string): string | null {
  const row = getDb()
    .prepare(
      'SELECT id FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    )
    .get(sessionId) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * A sweep run session's turn ended. Check the budget; if the run is still
 * open, finish it after a quiet period unless the session moved on (a new
 * message means another turn is continuing the run). Nobody watches a sweep,
 * so an agent that stops early must not leave it running forever.
 */
export function onReleaseSweepTurnEnd(deps: ReleaseSweepDeps, sessionId: string): void {
  try {
    const run = getStmts().getQaRunBySession.get(sessionId);
    if (!run || run.status !== 'running') return;
    const sweep = getReleaseSweepByRun(run.id);
    if (!sweep || sweep.status !== 'running') return;
    if (enforceReleaseSweepBudget(deps, run.id)) return;
    const marker = latestMessageId(sessionId);
    const existing = idleTimers.get(run.id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      idleTimers.delete(run.id);
      try {
        if (latestMessageId(sessionId) !== marker) return;
        finishSweepRun(deps, run.id, false);
      } catch (e) {
        console.error(`[qa] finishing idle release sweep run ${run.id} failed:`, e);
      }
    }, RELEASE_SWEEP_IDLE_FINISH_MS);
    timer.unref?.();
    idleTimers.set(run.id, timer);
  } catch (e) {
    console.error(`[qa] release sweep turn-end check failed session=${sessionId}:`, e);
  }
}

/**
 * A model step was counted for `sessionId`. If it is a running sweep's
 * session, check the budget. The stop is deferred so it never runs inside
 * the chat stream's event handler that reported the step.
 */
export function onReleaseSweepStepTokens(deps: ReleaseSweepDeps, sessionId: string): void {
  try {
    const run = getStmts().getQaRunBySession.get(sessionId);
    if (!run || run.status !== 'running') return;
    const sweep = getReleaseSweepByRun(run.id);
    if (!sweep || sweep.status !== 'running') return;
    setImmediate(() => {
      try {
        enforceReleaseSweepBudget(deps, run.id);
      } catch (e) {
        console.error(`[qa] release sweep budget check failed run=${run.id}:`, e);
      }
    });
  } catch (e) {
    console.error(`[qa] release sweep step check failed session=${sessionId}:`, e);
  }
}

// ── Deploy trigger ────────────────────────────────────────────────────────

let sweepDeps: ReleaseSweepDeps | null = null;
let unsubscribeTurnEnds: (() => void) | null = null;
let unsubscribeSteps: (() => void) | null = null;

export function initReleaseSweeps(deps: ReleaseSweepDeps): void {
  sweepDeps = deps;
  unsubscribeTurnEnds?.();
  unsubscribeTurnEnds = subscribeAllTurnEnds((sid) => {
    if (sweepDeps) onReleaseSweepTurnEnd(sweepDeps, sid);
  });
  unsubscribeSteps?.();
  unsubscribeSteps = onSessionStepTokens((sid) => {
    if (sweepDeps) onReleaseSweepStepTokens(sweepDeps, sid);
  });
}

function timestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const iso = value.includes('T') ? value : value.replace(' ', 'T');
  const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}Z`);
  return Number.isFinite(ms) ? ms : 0;
}

/** The deployment a broadcast reports as newly successful, or null. */
export function releaseSweepDeploymentFor(
  data: Record<string, unknown>,
  now = Date.now(),
): ReleaseSweepDeployment | null {
  if (data.type !== 'deployment_update') return null;
  const d = data.deployment as Partial<DeploymentRow> | undefined;
  if (!d || d.status !== 'success' || typeof d.id !== 'string') return null;
  if (typeof d.project_id !== 'string' || typeof d.environment !== 'string') return null;
  const completed = timestampMs(d.completed_at ?? d.updated_at ?? null);
  if (completed && now - completed > RELEASE_SWEEP_MAX_DEPLOY_AGE_MS) return null;
  return {
    id: d.id,
    project_id: d.project_id,
    environment: d.environment,
    ref: typeof d.ref === 'string' ? d.ref : '',
    triggered_by: typeof d.triggered_by === 'string' ? d.triggered_by : null,
  };
}

/** Start a sweep when a broadcast reports a successful deploy to an opted-in environment. */
export function observeBroadcastForReleaseSweep(data: Record<string, unknown>): void {
  if (!sweepDeps) return;
  const deployment = releaseSweepDeploymentFor(data);
  if (!deployment) return;
  const target = getReleaseSweepTarget(deployment.project_id, deployment.environment);
  if (!target?.enabled) return;
  const deps = sweepDeps;
  void startReleaseSweep(deps, deployment).catch((e) =>
    console.error(`[qa] release sweep for deployment ${deployment.id} failed:`, e),
  );
}

/**
 * Start a sweep by hand for an environment, against its latest successful
 * deploy's ref when there is one. Each call is its own sweep.
 */
export async function startManualReleaseSweep(
  deps: ReleaseSweepDeps,
  projectId: string,
  environment: string,
  userId: string | null,
): Promise<ReleaseSweepRow> {
  const target = getReleaseSweepTarget(projectId, environment);
  if (!target?.targetUrl) {
    throw new ReleaseSweepError(
      `Set a target URL for ${environment} in the release sweep settings first`,
      409,
      'no_target',
    );
  }
  if (!target.enabled) {
    throw new ReleaseSweepError(
      `The release sweep is off for ${environment}`,
      409,
      'sweep_disabled',
    );
  }
  // One sweep per environment at a time. This also keeps a sweep from
  // starting more of itself: its QA agent may reach "Run now" while walking
  // the app, and each started sweep would get its own budget.
  const running = getDb()
    .prepare(
      `SELECT id FROM qa_release_sweeps
        WHERE project_id = ? AND environment = ? AND status = 'running' LIMIT 1`,
    )
    .get(projectId, environment) as { id: string } | undefined;
  if (running) {
    throw new ReleaseSweepError(
      `A release sweep of ${environment} is already running; wait for it to finish`,
      409,
      'sweep_running',
    );
  }
  const latest = getDb()
    .prepare(
      `SELECT ref FROM deployments WHERE project_id = ? AND environment = ? AND status = 'success'
        ORDER BY completed_at DESC LIMIT 1`,
    )
    .get(projectId, environment) as { ref: string } | undefined;
  const row = await startReleaseSweep(deps, {
    id: `manual-${randomUUID()}`,
    project_id: projectId,
    environment,
    ref: latest?.ref ?? '',
    triggered_by: userId,
  });
  if (!row) throw new ReleaseSweepError('The sweep did not start', 409, 'not_started');
  return row;
}

export function getReleaseSweep(projectId: string, sweepId: string): ReleaseSweepView | null {
  const row = getSweep(sweepId);
  return row && row.project_id === projectId ? serializeReleaseSweep(row) : null;
}

/** Test-only: drop the module's timers and deps. */
export function __testResetReleaseSweeps(): void {
  for (const t of idleTimers.values()) clearTimeout(t);
  idleTimers.clear();
  unsubscribeTurnEnds?.();
  unsubscribeTurnEnds = null;
  unsubscribeSteps?.();
  unsubscribeSteps = null;
  sweepDeps = null;
}

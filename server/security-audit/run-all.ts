/**
 * One security scan of a project across every category: the OSV dependency
 * audit plus the secret, code, IaC and cloud scanners. The manual scan route,
 * the schedule and the on-push hook all start scans here.
 *
 * - Dependencies run through `runSecurityScan` unchanged (its findings table,
 *   sweep and card stay as they are); its outcome is also written to
 *   `security_scan_runs` so every category's latest run reads from one place.
 * - The repo scanners (secret, code, IaC) share ONE export of the
 *   default-branch tip and run one after another to bound CPU and memory on
 *   the Hub host. Each engine builds its own neutralized mirror of that
 *   export (`scanner-exec.ts`), so the export itself is only read. It is
 *   removed however the scan ends.
 * - The cloud scanner reuses the project's infra monitoring profile.
 * - Every scanner run is recorded through the scan findings store, with its
 *   whole result so the fixed sweep sees `incompletePaths`, `notEvaluated`
 *   and `coveredScopes`. A scanner that throws is recorded as failed with its
 *   error and clears nothing.
 * - With AI triage on, new or reopened high and critical secret, code and
 *   IaC findings, then open ones still without a verdict in the scanned
 *   categories, get an advisory verdict (`ai-triage.ts`) after the repo
 *   scanners, while the export still exists and before the card opens, so
 *   the card shows each verdict. Triage failing never fails the scan.
 * - One kanban card per scan for new or reopened high and critical scanner
 *   findings, together with the scan's new or reopened dependency findings
 *   (the dependency scan opens no card of its own inside a full scan).
 *   Findings owed a card are queued in the transaction that persists them and
 *   the queue is cleared in the card's transaction, so a card error leaves
 *   them queued for the next scan instead of losing them.
 *
 * One scan runs per project at a time across all triggers. The lock is taken
 * synchronously in {@link beginSecurityScan}, so two callers in the same tick
 * cannot both start.
 */

import { v4 as uuidv4 } from 'uuid';
import config from '../config.js';
import { getDb } from '../db.js';
import {
  gitHostRepoPath,
  hostedRepoDefaultBranch,
  hostedRepoExists,
} from '../git-host/repo-store.js';
import { revParse } from '../native-pr/git-read.js';
import { automaticWorkRefusal } from '../project-autonomy.js';
import { getProjectAwsMonitoringProfile } from '../project-aws-spawn.js';
import { stayInOrg } from '../org-work.js';
import type { ScannedVersion } from '../security-evidence-store.js';
import { noteSecurityScan } from '../security-findings.js';
import { liveVersion, sameVersion } from '../security-live-version.js';
import type { BroadcastFn, Project, Stmts } from '../types.js';
import {
  aiTriageEnabled,
  aiTriageMaxPerRun,
  createDefaultTriageRunner,
  runAiTriage,
  type TriageRunnerResult,
} from './ai-triage.js';
import { generateScanFindingsCard } from './card-generation.js';
import { createAwsCloudScanner, NO_AWS_PROFILE_MESSAGE } from './cloud/aws-scanner.js';
import { OsvAdvisorySource } from './osv.js';
import { exportRepoAtRef, type RepoExport } from './repo-export.js';
import {
  runSecurityScan,
  SecurityScanError,
  type RunSecurityScanDeps,
  type RunSecurityScanResult,
} from './run.js';
import {
  createScanFindingsStore,
  type ScanFinding,
  type ScanFindingsStore,
  type ScanRun,
} from './scan-findings-store.js';
import {
  SECURITY_RUN_CATEGORIES,
  securityCategoriesOf,
  type Scanner,
  type SecurityRunCategory,
} from './scan-types.js';
import { createActionsScanner } from './scanners/actions.js';
import { createComposeScanner } from './scanners/compose.js';
import { createLiveSiteScanner } from './live-site/scanner.js';
import { createIacScanner } from './scanners/iac.js';
import { createSastScanner } from './scanners/sast.js';
import { createRepoRulesSecretsScanner, createSecretsScanner } from './scanners/secrets.js';
import {
  createSecurityAuditStore,
  type SecurityAuditStore,
  type SecurityFindingRow,
} from './findings-store.js';
import { toolVersion } from './tool-runner.js';
import type { AdvisorySource } from './types.js';

/** `deploy`: after a verified production deploy of a self-running project. */
export type SecurityScanTrigger = 'manual' | 'schedule' | 'push' | 'deploy';

/** Categories whose scanners read the repo export. */
const REPO_CATEGORIES: ReadonlySet<SecurityRunCategory> = new Set(['secret', 'code', 'iac']);

/** Longest error message kept on a run row. */
const MAX_ERROR_LENGTH = 500;

/** WebSocket event type sent when a scan starts and when it finishes. */
export const SECURITY_SCAN_EVENT = 'security_scan_update';

/**
 * The scanners a full scan runs, in run order. Both secret scanners run: the
 * built-in gitleaks rules and the repo's own `.gitleaks.toml` rules record
 * separate runs and sweeps (see `scanners/secrets.ts`). The IaC category has
 * three: Trivy, zizmor for GitHub Actions workflows and Opengrep's compose
 * pack, each with its own run and sweep.
 */
export function defaultScanners(): Scanner[] {
  return [
    createSecretsScanner(),
    createRepoRulesSecretsScanner(),
    createSastScanner(),
    createIacScanner(),
    createActionsScanner(),
    createComposeScanner(),
    createAwsCloudScanner(),
    createLiveSiteScanner(),
  ];
}

/** True when the project has an AWS monitoring profile designated. */
export function projectHasInfraProfile(project: Project): boolean {
  return getProjectAwsMonitoringProfile(project) !== null;
}

/**
 * Whether one category is on for the project. An explicit boolean in
 * `securityScan.categories` wins; otherwise every category is on except
 * `cloud`, which defaults on only when an infra profile is designated.
 * A project created with the self-running option has all of them on, and only
 * such a project has `live_site`.
 */
export function securityCategoryEnabled(project: Project, category: SecurityRunCategory): boolean {
  if (!securityCategoriesOf(project).includes(category)) return false;
  const explicit = project.securityScan?.categories?.[category];
  if (typeof explicit === 'boolean') return explicit;
  // Nobody sets up the scans of a self-running project, so all of them are on.
  if (project.autonomy) return true;
  return category === 'cloud' ? projectHasInfraProfile(project) : true;
}

/** Enabled categories for a trigger. A push changes neither `cloud` nor the `live_site`. */
export function enabledSecurityCategories(
  project: Project,
  trigger: SecurityScanTrigger = 'schedule',
): SecurityRunCategory[] {
  return SECURITY_RUN_CATEGORIES.filter(
    (c) =>
      securityCategoryEnabled(project, c) &&
      !(trigger === 'push' && (c === 'cloud' || c === 'live_site')),
  );
}

export interface SecurityScanInProgress {
  runGroupId: string;
  startedAt: number;
  trigger: SecurityScanTrigger;
  categories: SecurityRunCategory[];
}

interface InFlight extends SecurityScanInProgress {
  done: Promise<unknown>;
}

const inFlight = new Map<string, InFlight>();

/** The scan running for the project right now, if any. */
export function securityScanInProgress(projectId: string): SecurityScanInProgress | null {
  const entry = inFlight.get(projectId);
  if (!entry) return null;
  return {
    runGroupId: entry.runGroupId,
    startedAt: entry.startedAt,
    trigger: entry.trigger,
    categories: [...entry.categories],
  };
}

/** Resolves once no scan runs for the project (never rejects). */
export async function whenSecurityScanIdle(projectId: string): Promise<void> {
  for (let entry = inFlight.get(projectId); entry; entry = inFlight.get(projectId)) {
    await entry.done.then(
      () => {},
      () => {},
    );
  }
}

/**
 * Run `task` holding the project's scan lock, or return null without running
 * it when a scan already holds it. The lock is taken before this returns.
 */
export function tryWithSecurityScanLock<T>(
  info: { projectId: string; runGroupId?: string; trigger: SecurityScanTrigger },
  categories: SecurityRunCategory[],
  task: (lock: SecurityScanInProgress) => Promise<T>,
  now: () => number = Date.now,
): { lock: SecurityScanInProgress; done: Promise<T> } | null {
  if (inFlight.has(info.projectId)) return null;
  const lock: SecurityScanInProgress = {
    runGroupId: info.runGroupId ?? uuidv4(),
    startedAt: now(),
    trigger: info.trigger,
    categories: [...categories],
  };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const entry: InFlight = { ...lock, done: gate };
  inFlight.set(info.projectId, entry);
  const done = (async () => {
    try {
      return await task(lock);
    } finally {
      if (inFlight.get(info.projectId) === entry) inFlight.delete(info.projectId);
      release();
    }
  })();
  return { lock, done };
}

/** Test seam: forget every in-flight lock. */
export function __resetSecurityScanLocks(): void {
  inFlight.clear();
}

/** Thrown by {@link runAllSecurityScans} when the project already has a scan running. */
export class SecurityScanBusyError extends Error {
  constructor(readonly inProgress: SecurityScanInProgress) {
    super('A security scan is already running for this project.');
    this.name = 'SecurityScanBusyError';
  }
}

/** First line of an error, bounded, for a run row. */
export function runErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const first = (raw.split('\n')[0] ?? '').trim() || 'scan failed';
  return first.length > MAX_ERROR_LENGTH ? `${first.slice(0, MAX_ERROR_LENGTH)}...` : first;
}

export interface DependencyScanDeps {
  scanDeps: RunSecurityScanDeps;
  scanStore: ScanFindingsStore;
  runScan?: typeof runSecurityScan;
  now?: () => number;
}

/**
 * Run the dependency (OSV) scan and record its run row. The scan and its card
 * behave exactly as {@link runSecurityScan}; errors are rethrown after they
 * are recorded. A dry run (a ref other than the default-branch tip) and a bad
 * ref are not recorded: neither says anything about the project's state.
 */
export async function runDependencyScanRecorded(
  deps: DependencyScanDeps,
  args: Parameters<typeof runSecurityScan>[1],
): Promise<RunSecurityScanResult> {
  const now = deps.now ?? Date.now;
  const runScan = deps.runScan ?? runSecurityScan;
  const startedAt = now();
  const record = (fields: Parameters<ScanFindingsStore['recordDependencyRun']>[0]) => {
    try {
      deps.scanStore.recordDependencyRun(fields);
    } catch (err) {
      console.error(
        `[security-scan] could not record the dependency run for ${args.project.id}: ${runErrorMessage(err)}`,
      );
    }
  };
  let result: RunSecurityScanResult;
  try {
    result = await runScan(deps.scanDeps, args);
  } catch (err) {
    const unavailable =
      err instanceof SecurityScanError && (err.code === 'not_hosted' || err.code === 'empty_repo');
    if (!(err instanceof SecurityScanError && err.code === 'bad_ref')) {
      record({
        projectId: args.project.id,
        status: unavailable ? 'unavailable' : 'failed',
        ref: args.ref ?? null,
        startedAt,
        finishedAt: now(),
        error: runErrorMessage(err),
      });
    }
    throw err;
  }
  if (!result.dryRun) {
    record({
      projectId: args.project.id,
      status: 'succeeded',
      ref: result.ref,
      startedAt,
      finishedAt: now(),
      findingCount: result.vulnerableFindings,
      newCount: result.summary.newFindings.length,
      reopenedCount: result.summary.reopenedFindings.length,
      fixedCount: result.summary.fixed,
    });
  }
  return result;
}

export interface RunAllDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
  /** Advisory source for the dependency scan. Defaults to OSV over the network. */
  advisorySource?: AdvisorySource;
  /** Dependency findings store override (tests). */
  store?: SecurityAuditStore;
  /** Scanner findings store override. Defaults to one on the shared db. */
  scanStore?: ScanFindingsStore;
  /** Dependency scan override (tests). Defaults to {@link runSecurityScan}. */
  runDependencyScan?: typeof runSecurityScan;
  /** Scanners to run. Defaults to {@link defaultScanners}. */
  scanners?: readonly Scanner[];
  /** Export seam (tests). Defaults to {@link exportRepoAtRef}. */
  exportRepo?: (projectId: string, ref: string) => Promise<RepoExport>;
  /** Branch tip seam (tests). Defaults to rev-parse in the hosted bare repo. */
  branchTip?: (projectId: string, branch: string) => Promise<string | null>;
  /** Default branch seam (tests). Defaults to the hosted repo's. */
  defaultBranch?: (projectId: string) => Promise<string | null>;
  /** Hosted repo check (tests). Defaults to gitHost agenthub with a bare repo on disk. */
  isHosted?: (project: Project) => boolean;
  /** Card generation override (tests). */
  cardGenerator?: typeof generateScanFindingsCard;
  /** AI triage runner seam (tests). Defaults to the project's agent, tool-less. */
  triageRunner?: (project: Project, userId: string | null) => TriageRunnerResult;
  /** AI triage time limits (tests). */
  triageCallTimeoutMs?: number;
  triageBudgetMs?: number;
  now?: () => number;
  dataDir?: string;
  log?: (msg: string) => void;
}

export interface RunAllArgs {
  project: Project;
  /** Categories to scan. Defaults to the project's enabled ones for the trigger. */
  categories?: SecurityRunCategory[];
  trigger: SecurityScanTrigger;
  /** Open the scan's card for new findings. Default true. */
  generateCard?: boolean;
  createdBy?: string | null;
  /** The production deployment this scan follows, for the evidence log. */
  deploymentId?: string | null;
}

export interface RunAllResult {
  runGroupId: string;
  trigger: SecurityScanTrigger;
  categories: SecurityRunCategory[];
  startedAt: number;
  finishedAt: number;
  /** Commit the repo scanners read; null when none ran against an export. */
  commit: string | null;
  /** Dependency scan result; null when not requested or it failed. */
  dependency: RunSecurityScanResult | null;
  /** Why the dependency scan did not finish, when it did not. */
  dependencyError: string | null;
  /** Scanner runs recorded by this scan (not the dependency run). */
  runs: ScanRun[];
  /** New and reopened scanner findings of this scan, every severity. */
  newFindings: ScanFinding[];
  /** The scan's one card: new dependency and high/critical scanner findings. */
  cardId: string | null;
}

/**
 * Start a scan in the background. Returns null without starting anything when
 * the project already has a scan running.
 */
export function beginSecurityScan(
  deps: RunAllDeps,
  args: RunAllArgs,
): { lock: SecurityScanInProgress; done: Promise<RunAllResult> } | null {
  const categories = normalizeCategories(
    args.categories ?? enabledSecurityCategories(args.project, args.trigger),
  );
  const now = deps.now ?? Date.now;
  const started = tryWithSecurityScanLock(
    { projectId: args.project.id, trigger: args.trigger },
    categories,
    async (lock) => {
      broadcastScan(deps, args.project.id, lock, 'started');
      try {
        const scan = () => executeScan(deps, args, lock, categories);
        // What follows a scan of a self-running project belongs to its organization.
        return await (args.project.autonomy ? stayInOrg(scan) : scan());
      } finally {
        broadcastScan(deps, args.project.id, lock, 'finished');
      }
    },
    now,
  );
  return started;
}

/** Run a scan to completion. Throws {@link SecurityScanBusyError} when one is running. */
export async function runAllSecurityScans(
  deps: RunAllDeps,
  args: RunAllArgs,
): Promise<RunAllResult> {
  const started = beginSecurityScan(deps, args);
  if (!started) {
    throw new SecurityScanBusyError(
      securityScanInProgress(args.project.id) as SecurityScanInProgress,
    );
  }
  return started.done;
}

function normalizeCategories(categories: SecurityRunCategory[]): SecurityRunCategory[] {
  const wanted = new Set(categories);
  return SECURITY_RUN_CATEGORIES.filter((c) => wanted.has(c));
}

function broadcastScan(
  deps: RunAllDeps,
  projectId: string,
  lock: SecurityScanInProgress,
  state: 'started' | 'finished',
): void {
  try {
    deps.broadcast({
      type: SECURITY_SCAN_EVENT,
      projectId,
      runGroupId: lock.runGroupId,
      state,
      trigger: lock.trigger,
      categories: lock.categories,
    });
  } catch {
    // A broadcast failure must not fail the scan.
  }
}

function defaultIsHosted(project: Project, dataDir: string): boolean {
  return project.gitHost === 'agenthub' && hostedRepoExists(project.id, dataDir);
}

async function executeScan(
  deps: RunAllDeps,
  args: RunAllArgs,
  lock: SecurityScanInProgress,
  categories: SecurityRunCategory[],
): Promise<RunAllResult> {
  const { project } = args;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((msg: string) => console.log(msg));
  const dataDir = deps.dataDir ?? config.dataDir;
  const scanStore = deps.scanStore ?? createScanFindingsStore(getDb());
  const wanted = new Set(categories);

  const result: RunAllResult = {
    runGroupId: lock.runGroupId,
    trigger: lock.trigger,
    categories,
    startedAt: lock.startedAt,
    finishedAt: lock.startedAt,
    commit: null,
    dependency: null,
    dependencyError: null,
    runs: [],
    newFindings: [],
    cardId: null,
  };

  // A self-running project has a card per finding instead (`security-findings.ts`).
  const queueCards = args.generateCard !== false && !project.autonomy?.enabled;
  if (wanted.has('dependency')) {
    try {
      result.dependency = await runDependencyScanRecorded(
        {
          scanDeps: {
            stmts: deps.stmts,
            broadcast: deps.broadcast,
            advisorySource: deps.advisorySource ?? new OsvAdvisorySource(),
            store: deps.store,
            dataDir,
            // The full scan opens one card for every category at the end.
            // runSecurityScan calls this inside the transaction that persists
            // the findings, so queueing them is atomic with storing them.
            cardGenerator: (_cardDeps, card) => {
              scanStore.queueCardFindings(
                project.id,
                'dependency',
                card.newFindings.map((f) => f.id),
                now(),
              );
              return { card: null, created: false };
            },
          },
          scanStore,
          runScan: deps.runDependencyScan,
          now,
        },
        { project, generateCard: queueCards, createdBy: args.createdBy ?? null },
      );
    } catch (err) {
      result.dependencyError = runErrorMessage(err);
      log(`[security-scan] ${project.id} dependency scan failed: ${result.dependencyError}`);
    }
  }

  const scanners = deps.scanners ?? defaultScanners();
  const record = (
    scanner: Scanner,
    ref: string | null,
    startedAt: number,
    outcome: { result?: Awaited<ReturnType<Scanner['run']>>; error?: string },
  ): void => {
    try {
      const summary = scanStore.recordRun({
        projectId: project.id,
        scanner: scanner.scanner,
        category: scanner.category,
        ref,
        startedAt,
        finishedAt: now(),
        queueCard: queueCards,
        ...outcome,
      });
      result.runs.push(summary.run);
      result.newFindings.push(...summary.newFindings, ...summary.reopenedFindings);
    } catch (err) {
      log(
        `[security-scan] ${project.id} could not record the ${scanner.scanner} run: ${runErrorMessage(err)}`,
      );
    }
  };
  const runOne = async (
    scanner: Scanner,
    ref: string,
    workdir?: string,
    staleReason?: () => Promise<string | null>,
  ): Promise<void> => {
    const startedAt = now();
    try {
      const scanned = await scanner.run({
        projectId: project.id,
        ref,
        workdir,
        secretsAllowlist: project.securityScan?.secretsAllowlist,
      });
      // Results persist (upsert, fixed sweep, card queue) only while they
      // still describe the default branch; a stale run records as failed,
      // which touches no finding.
      const stale = staleReason ? await staleReason() : null;
      if (stale) {
        log(`[security-scan] ${project.id} ${scanner.scanner}: ${stale}`);
        record(scanner, ref, startedAt, { error: stale });
        return;
      }
      record(scanner, ref, startedAt, { result: scanned });
    } catch (err) {
      const error = runErrorMessage(err);
      log(`[security-scan] ${project.id} ${scanner.scanner} failed: ${error}`);
      record(scanner, ref, startedAt, { error });
    }
  };
  const markAll = (
    list: Scanner[],
    ref: string | null,
    outcome: { error?: string; unavailable?: string },
  ) => {
    const at = now();
    for (const scanner of list) {
      record(
        scanner,
        ref,
        at,
        outcome.unavailable !== undefined
          ? { result: { findings: [], unavailable: outcome.unavailable } }
          : { error: outcome.error },
      );
    }
  };

  const triage = async (exportDir: string): Promise<void> => {
    if (!aiTriageEnabled(project)) return;
    // It calls a model, which a pause or a reached cap rules out. The scanners need none.
    const held =
      args.trigger === 'manual' ? null : automaticWorkRefusal(project, 'security_triage');
    if (held) {
      log(`[security-triage] ${project.id} skipped: ${held}`);
      return;
    }
    // Open findings with no verdict yet in the categories this scan just read
    // also qualify: otherwise findings that predate turning triage on, or
    // whose turn failed, would never get one. New findings stay first.
    const scannedCategories = new Set(
      result.runs.flatMap((r) =>
        r.status === 'succeeded' && r.category !== 'dependency' ? [r.category] : [],
      ),
    );
    const untriaged = [...scannedCategories].flatMap((category) =>
      scanStore
        .listFindings(project.id, { status: 'open', category })
        .filter((f) => f.triage === null),
    );
    if (result.newFindings.length === 0 && untriaged.length === 0) return;
    try {
      const userId = args.createdBy ?? project.ownerUserId ?? null;
      const made = deps.triageRunner
        ? deps.triageRunner(project, userId)
        : createDefaultTriageRunner(config, project, userId);
      if ('unavailable' in made) {
        log(`[security-triage] ${project.id} skipped: ${made.unavailable}`);
        return;
      }
      const out = await runAiTriage(
        {
          store: scanStore,
          runner: made.runner,
          now,
          log,
          callTimeoutMs: deps.triageCallTimeoutMs,
          totalBudgetMs: deps.triageBudgetMs,
        },
        {
          projectId: project.id,
          findings: result.newFindings,
          untriaged,
          exportDir,
          max: aiTriageMaxPerRun(project),
        },
      );
      if (out.triaged.length || out.failed.length || out.skipped) {
        log(
          `[security-triage] ${project.id} triaged ${out.triaged.length}, failed ${out.failed.length}, skipped ${out.skipped}`,
        );
      }
    } catch (err) {
      log(`[security-triage] ${project.id} triage failed: ${runErrorMessage(err)}`);
    }
  };

  const repoScanners = scanners.filter(
    (s) => wanted.has(s.category) && REPO_CATEGORIES.has(s.category),
  );
  if (repoScanners.length > 0) {
    await runRepoScanners(deps, project, dataDir, repoScanners, result, runOne, markAll, triage);
  }

  if (wanted.has('cloud')) {
    for (const scanner of scanners.filter((s) => s.category === 'cloud')) {
      await runOne(scanner, 'aws');
    }
  }

  let live: ScannedVersion | null | undefined;
  if (wanted.has('live_site') && project.autonomy) {
    const before = liveVersion(project.id);
    for (const scanner of scanners.filter((s) => s.category === 'live_site')) {
      await runOne(scanner, 'live');
    }
    live = null;
    if (before && sameVersion(before, liveVersion(project.id))) {
      const { deploymentId, ref, chosenAt } = before;
      live = { deploymentId, ref, chosenAt };
    }
  }

  if (queueCards) {
    try {
      result.cardId = deliverScanCard(deps, project.id, scanStore, args.createdBy ?? null);
    } catch (err) {
      // The findings stay queued; the next scan of the project opens the card.
      log(
        `[security-scan] ${project.id} could not open the findings card, will retry next scan: ${runErrorMessage(err)}`,
      );
    }
  }

  result.finishedAt = now();
  noteSecurityScan(
    project,
    {
      ...{ id: lock.runGroupId, trigger: lock.trigger, startedAt: lock.startedAt },
      ...{ categories: result.categories, commit: result.commit, live },
    },
    {
      ...{ broadcast: deps.broadcast, now: result.finishedAt },
      deploymentId: args.deploymentId ?? null,
    },
  );
  const counted = result.runs.map((r) => `${r.scanner}:${r.status}`).join(', ');
  log(
    `[security-scan] ${project.id} (${lock.trigger}) finished: ${counted || 'no scanner runs'}` +
      `${result.newFindings.length ? `, ${result.newFindings.length} new/reopened` : ''}` +
      `${result.cardId ? ` -> card ${result.cardId}` : ''}`,
  );
  return result;
}

/**
 * Open one card for every finding queued for one (this scan's, plus any a
 * failed earlier card left behind). Findings dismissed or fixed meanwhile are
 * dropped. The card and the queue clearing share one transaction: a card
 * error leaves the queue in place.
 */
function deliverScanCard(
  deps: RunAllDeps,
  projectId: string,
  scanStore: ScanFindingsStore,
  createdBy: string | null,
): string | null {
  return scanStore.deliverPendingCard(projectId, (pending) => {
    if (pending.dependency.length === 0 && pending.scan.length === 0) return null;
    const findings = pending.scan
      .map((id) => scanStore.getFinding(projectId, id))
      .filter((f): f is ScanFinding => f !== null && f.status === 'open');
    let dependencyFindings: SecurityFindingRow[] = [];
    if (pending.dependency.length > 0) {
      const store = deps.store ?? createSecurityAuditStore(getDb());
      dependencyFindings = pending.dependency
        .map((id) => store.getFinding(projectId, id))
        .filter((f): f is SecurityFindingRow => f !== null && f.status === 'open');
    }
    if (findings.length === 0 && dependencyFindings.length === 0) return null;
    const cardGenerator = deps.cardGenerator ?? generateScanFindingsCard;
    const card = cardGenerator(
      { stmts: deps.stmts, broadcast: deps.broadcast },
      { projectId, findings, dependencyFindings, createdBy },
    );
    return card.card?.id ?? null;
  });
}

async function runRepoScanners(
  deps: RunAllDeps,
  project: Project,
  dataDir: string,
  scanners: Scanner[],
  result: RunAllResult,
  runOne: (
    scanner: Scanner,
    ref: string,
    workdir?: string,
    staleReason?: () => Promise<string | null>,
  ) => Promise<void>,
  markAll: (
    list: Scanner[],
    ref: string | null,
    outcome: { error?: string; unavailable?: string },
  ) => void,
  afterScan: (exportDir: string) => Promise<void>,
): Promise<void> {
  const log = deps.log ?? ((msg: string) => console.log(msg));
  const isHosted = deps.isHosted ?? ((p: Project) => defaultIsHosted(p, dataDir));
  if (!isHosted(project)) {
    markAll(scanners, null, { unavailable: 'project is not Agent Hub-hosted' });
    return;
  }
  const defaultBranch =
    deps.defaultBranch ?? ((id: string) => hostedRepoDefaultBranch(id, dataDir));
  let branch: string | null;
  try {
    branch = await defaultBranch(project.id);
  } catch (err) {
    markAll(scanners, null, {
      error: `could not read the default branch: ${runErrorMessage(err)}`,
    });
    return;
  }
  if (!branch) {
    markAll(scanners, null, { unavailable: 'repository has no default branch yet' });
    return;
  }

  const exportRepo =
    deps.exportRepo ?? ((id: string, ref: string) => exportRepoAtRef(id, ref, { dataDir }));
  let exported: RepoExport;
  try {
    exported = await exportRepo(project.id, branch);
  } catch (err) {
    markAll(scanners, branch, { error: `repo export failed: ${runErrorMessage(err)}` });
    return;
  }
  result.commit = exported.commit;
  // The scan lock does not stop git pushes. Re-check the tip right before
  // each result is persisted, like the dependency scan does (run.ts): a push
  // during the scan would otherwise let an older commit's results reopen or
  // fix findings of the newer one.
  const branchTip =
    deps.branchTip ?? ((id: string, ref: string) => revParse(gitHostRepoPath(id, dataDir), ref));
  const scannedBranch = branch;
  let movedReason: string | null = null;
  // Both the default branch's name and its tip are read again: an admin can
  // switch the default branch mid-scan without the scan lock, and then the
  // old branch's results are no longer the project's state even if that
  // branch did not move.
  const staleReason = async (): Promise<string | null> => {
    if (movedReason) return movedReason;
    let current: string | null;
    let tip: string | null;
    try {
      current = await defaultBranch(project.id);
      tip = current === scannedBranch ? await branchTip(project.id, scannedBranch) : null;
    } catch (err) {
      return `could not confirm the default branch tip, results not recorded: ${runErrorMessage(err)}`;
    }
    if (current === scannedBranch && tip === exported.commit) return null;
    movedReason =
      current !== scannedBranch
        ? `the default branch changed from ${scannedBranch} to ${current ?? '(none)'} during the scan; results not recorded`
        : `${scannedBranch} moved past ${exported.commit.slice(0, 12)} during the scan; results not recorded (the next scan reads the new tip)`;
    return movedReason;
  };
  try {
    // One after another: each engine is CPU and memory heavy on the Hub host.
    for (const scanner of scanners) {
      if (movedReason) {
        // Already stale: do not spend CPU on a tree nothing will be stored from.
        markAll([scanner], exported.commit, { error: movedReason });
        continue;
      }
      await runOne(scanner, exported.commit, exported.dir, staleReason);
    }
    // Needs the export for code excerpts, so it runs before the cleanup.
    if (!movedReason) await afterScan(exported.dir);
  } finally {
    try {
      await exported.cleanup();
    } catch (err) {
      log(
        `[security-scan] ${project.id} could not remove the repo export: ${runErrorMessage(err)}`,
      );
    }
  }
}

/** Categories a request may name, in display order. */
export function isSecurityRunCategory(value: unknown): value is SecurityRunCategory {
  return (SECURITY_RUN_CATEGORIES as readonly unknown[]).includes(value);
}

/** Whether one engine can run on this Hub for the project. */
export interface SecurityToolAvailability {
  engine: string;
  categories: SecurityRunCategory[];
  available: boolean;
  /** First line of the engine's version output, when it reports one. */
  version: string | null;
  /** Why the engine is unavailable; null when available. */
  reason: string | null;
}

/**
 * Engine availability for the runs API: binaries are probed by running their
 * version command (cached once found), the cloud scan needs an AWS
 * monitoring profile, and OSV is a network API with nothing to install.
 */
export async function checkSecurityTools(
  project: Project,
  opts: { version?: typeof toolVersion } = {},
): Promise<SecurityToolAvailability[]> {
  const version = opts.version ?? toolVersion;
  const binary = async (
    engine: string,
    categories: SecurityRunCategory[],
    bin: string,
    args: string[],
  ): Promise<SecurityToolAvailability> => {
    const v = await version(bin, args).catch(() => null);
    return {
      engine,
      categories,
      available: v !== null,
      version: v,
      reason: v === null ? `${engine} not installed` : null,
    };
  };
  const hasProfile = projectHasInfraProfile(project);
  return [
    { engine: 'osv', categories: ['dependency'], available: true, version: null, reason: null },
    ...(await Promise.all([
      binary('gitleaks', ['secret'], config.gitleaksBin, ['version']),
      // Opengrep also runs the compose rule pack.
      binary('opengrep', ['code', 'iac'], config.opengrepBin, ['--version']),
      binary('trivy', ['iac'], config.trivyBin, ['--version']),
      binary('zizmor', ['iac'], config.zizmorBin, ['--version']),
    ])),
    {
      engine: 'aws',
      categories: ['cloud'],
      available: hasProfile,
      version: null,
      reason: hasProfile ? null : NO_AWS_PROFILE_MESSAGE,
    },
  ];
}

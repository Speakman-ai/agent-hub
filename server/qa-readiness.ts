/**
 * "Can Finalize QA test this project?", answered by trying it: boot the QA
 * environment at a commit, let the QA agent sign in and look at the main
 * screens, and store what that came to (`qa_readiness_checks`).
 *
 * One check per project runs at a time; a second request joins it. It runs in
 * this process and is not resumed: after a restart its row says that it was
 * interrupted, and the environment service stops what it left behind.
 *
 * `runCheck` owns everything a check starts. Its `finally` is the only place
 * that tears it down, and it runs however the check ends.
 *
 * Trouble with the runner, the QA agent or the Hub is not a level. Such a check
 * ends as `could_not_check` and the last finished one stays the result.
 *
 * A check of a session's own commit counts only for that session. Once the work
 * is merged the result is promoted to the project's own (`promoteMerged`): the
 * tested commit is on the default branch, or, after a squash or rebase merge,
 * the session merged after the check and the default branch now has the setup
 * the check was made with. This is looked at whenever the state is read.
 */
import { randomUUID } from 'crypto';
import { getDb, withDbHandle, type DbHandle } from './db.js';
import { closeBrowserSession } from './browser.js';
import { finishQaRunVideos } from './qa-run-video.js';
import { FEATURE_MAP_RELATIVE_PATH, parseFeatureMap, type FeatureEntry } from './feature-map.js';
import { worktreeGitRunner } from './finalize/base-drift.js';
import {
  CannotVerify,
  bootQaEnvironment,
  closeHeldQaRun,
  errorText,
  refreshQaEnvironment,
  runHeldQaRun,
  stopHeldEnvironments,
  unlessAborted,
  type HeldQaResources,
} from './finalize/qa-environment-session.js';
import { finalizeQaEnvironments } from './finalize/qa-environment-setup.js';
import { createQaEnvironmentStore } from './finalize/qa-environment-store.js';
import {
  QaEnvironmentOwnerGoneError,
  type QaEnvironment,
  type QaEnvironmentService,
} from './finalize/qa-environment.js';
import { describeBootFailure } from './finalize/qa-fix-findings.js';
import {
  defaultBranchCommit,
  hasProductionLikeData,
  qaSetupFingerprint,
  readFinalizeQaSetup,
  type QaSetupCommit,
} from './finalize/qa-setup.js';
import { judgeQaEnvironment } from './finalize/qa-verdict-policy.js';
import { openOrgDatabases, type OrgDatabase } from './org-databases.js';
import { waitForQaRun } from './qa-environment-runs.js';
import { listFinalizeQaAccounts, loadQaProjectPasswords } from './qa-environments.js';
import { redactQaSecrets } from './qa-secret-redaction.js';
import {
  describeRefusal,
  noteAccountLogin,
  refusedQaLogins,
  type QaLoginObservation,
} from './qa-logins.js';
import {
  READINESS_SEED_NOTE,
  closeReadinessPlan,
  createReadinessPlan,
  mainScreenCandidates,
  pickReadinessAccounts,
  readOtherAccountsAnswer,
  readScreensAnswer,
  readSignInAnswer,
  readinessCredentials,
  readinessEvidence,
} from './qa-readiness-answers.js';
import {
  judgeBootFailure,
  judgeMissingEnvironment,
  judgeReadiness,
  readinessLevel,
  seedStepNames,
  type QaReadinessFacts,
} from './qa-readiness-judge.js';
import type { QaReadinessCheckRow } from './qa-readiness-schema.js';
import { launchQaRun, type QaRunLaunchDeps } from './qa-run-launch.js';
import { sessionMergedAt } from './session-merge.js';
import type { Project, RouteDeps } from './types.js';
import {
  QA_READINESS_EVENT_ACTION,
  isQaTestable,
  qaReadinessGap,
  type QaReadinessCheck,
  type QaReadinessCheckResult,
  type QaReadinessScreen,
  type QaReadinessState,
} from '../shared/utils/qaReadiness.js';

/** The QA agent opens at most seven pages and signs in five times. */
export const QA_READINESS_TIMEOUT_MINUTES = 25;
const PROGRESS_INTERVAL_MS = 2_000;

export type QaReadinessDeps = QaRunLaunchDeps & Pick<RouteDeps, 'broadcast' | 'handleCancel'>;

/** Replaced in tests. */
export interface QaReadinessSeams {
  environments: () => QaEnvironmentService;
  readSetup: typeof readFinalizeQaSetup;
  readFeatures: (commit: QaSetupCommit) => Promise<FeatureEntry[]>;
  launch: typeof launchQaRun;
  waitForRun: typeof waitForQaRun;
  closeBrowser: (registryId: string) => Promise<unknown>;
  progressIntervalMs: number;
  timeoutMs: number;
}

/** The features at the commit. A missing or invalid map lists none. */
async function readFeaturesAt(commit: QaSetupCommit): Promise<FeatureEntry[]> {
  try {
    const git = worktreeGitRunner(commit.repoPath);
    const parsed = parseFeatureMap(
      await git(['show', `${commit.headSha}:${FEATURE_MAP_RELATIVE_PATH}`]),
    );
    return parsed.ok ? parsed.map.features : [];
  } catch {
    return [];
  }
}

const production = (): QaReadinessSeams => ({
  environments: finalizeQaEnvironments,
  readSetup: readFinalizeQaSetup,
  readFeatures: readFeaturesAt,
  launch: launchQaRun,
  waitForRun: waitForQaRun,
  closeBrowser: closeBrowserSession,
  progressIntervalMs: PROGRESS_INTERVAL_MS,
  timeoutMs: QA_READINESS_TIMEOUT_MINUTES * 60_000,
});

/** Checks this process runs, by id. */
const live = new Map<string, { abort: AbortController; done: Promise<void> }>();

// --- Rows -------------------------------------------------------------------

function readRow(org: DbHandle, id: string): QaReadinessCheckRow | undefined {
  return org.db.prepare('SELECT * FROM qa_readiness_checks WHERE id = ?').get(id) as
    | QaReadinessCheckRow
    | undefined;
}

function runningRow(org: DbHandle, projectId: string): QaReadinessCheckRow | undefined {
  return org.db
    .prepare(`SELECT * FROM qa_readiness_checks WHERE project_id = ? AND status = 'running'`)
    .get(projectId) as QaReadinessCheckRow | undefined;
}

/** Change a check that is still running. False when it has ended. */
function updateRunning(
  org: DbHandle,
  id: string,
  fields: Partial<Omit<QaReadinessCheckRow, 'id' | 'project_id'>>,
): boolean {
  const keys = Object.keys(fields) as Array<keyof typeof fields>;
  return (
    org.db
      .prepare(
        `UPDATE qa_readiness_checks SET ${keys.map((k) => `${k} = ?`).join(', ')}
          WHERE id = ? AND status = 'running'`,
      )
      .run(...keys.map((k) => fields[k] ?? null), id).changes === 1
  );
}

function viewCheck(org: DbHandle, row: QaReadinessCheckRow): QaReadinessCheck {
  const env =
    row.status === 'running'
      ? createQaEnvironmentStore(org.db).listForRun(row.id).at(-1)
      : undefined;
  return {
    id: row.id,
    projectId: row.project_id,
    sessionId: row.session_id,
    branch: row.branch,
    headSha: row.head_sha,
    status: row.status,
    step: row.step,
    waitingReason: env?.waitingReason ?? null,
    level: row.level,
    checks: JSON.parse(row.checks) as QaReadinessCheckResult[],
    screens: JSON.parse(row.screens) as QaReadinessScreen[],
    qaRunId: row.qa_run_id,
    error: row.error_code ? { code: row.error_code, message: row.error ?? '' } : null,
    promotedAt: row.promoted_at,
    startedAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

/**
 * End the rows of checks whose process is gone. Their environments belong to a
 * check that is over then, so the environment service stops them.
 */
function endInterrupted(org: DbHandle): void {
  const running = org.db
    .prepare(`SELECT id FROM qa_readiness_checks WHERE status = 'running'`)
    .all() as Array<{ id: string }>;
  for (const { id } of running) {
    if (live.has(id)) continue;
    updateRunning(org, id, {
      status: 'could_not_check',
      error_code: 'hub_restarted',
      error: 'Agent Hub restarted during the check. Start it again.',
      finished_at: Date.now(),
    });
  }
}

/** Every org's. At boot, and again for orgs whose database could not be read. */
export function endInterruptedQaReadinessChecks(
  orgs: () => OrgDatabase[] = openOrgDatabases,
): void {
  for (const { orgId, handle } of orgs()) {
    if (!handle) continue;
    try {
      endInterrupted(handle);
    } catch (err) {
      console.error(`[qa-readiness] ending interrupted checks of org ${orgId} failed:`, err);
    }
  }
}

// --- Running a check --------------------------------------------------------

export interface StartQaReadinessArgs {
  project: Project;
  commit: QaSetupCommit;
  /** The session whose commit it is. Null for the default branch. */
  sessionId: string | null;
  /** Owns the QA agent's session, and is recorded as who started the check. */
  ownerUserId: string | null;
  /** The org the project is in. */
  org: DbHandle;
}

/**
 * Start a check, or join the one that is running for the project. A joined one
 * may be of another commit: compare `headSha` and `sessionId`.
 */
export function startQaReadinessCheck(
  deps: QaReadinessDeps,
  args: StartQaReadinessArgs,
  seams: Partial<QaReadinessSeams> = {},
): { check: QaReadinessCheck; joined: boolean } {
  const { org, project, commit } = args;
  endInterrupted(org);
  const running = runningRow(org, project.id);
  if (running) return { check: viewCheck(org, running), joined: true };

  const id = randomUUID();
  org.db
    .prepare(
      `INSERT INTO qa_readiness_checks
         (id, project_id, session_id, branch, head_sha, started_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      project.id,
      args.sessionId,
      commit.branch,
      commit.headSha,
      args.ownerUserId,
      Date.now(),
    );
  const abort = new AbortController();
  const entry = { abort, done: Promise.resolve() };
  live.set(id, entry);
  entry.done = runCheck(deps, args, id, abort, { ...production(), ...seams });
  return { check: viewCheck(org, readRow(org, id)!), joined: false };
}

/** Resolves once the check with this id has ended and its teardown was requested. */
export async function waitForQaReadinessCheck(id: string): Promise<void> {
  await live.get(id)?.done;
}

/** Cancel the project's running check. False when there was none. */
export async function cancelQaReadinessCheck(org: DbHandle, projectId: string): Promise<boolean> {
  endInterrupted(org);
  const row = runningRow(org, projectId);
  const entry = row && live.get(row.id);
  if (!entry) return false;
  entry.abort.abort(new Error('cancelled'));
  await entry.done;
  return true;
}

type Outcome =
  | { kind: 'finished'; checks: QaReadinessCheckResult[]; screens: QaReadinessScreen[] }
  | { kind: 'could_not_check'; code: string; message: string };

const couldNot = (code: string, message: string): Outcome => ({
  kind: 'could_not_check',
  code,
  message,
});
const finished = (
  checks: QaReadinessCheckResult[],
  screens: QaReadinessScreen[] = [],
): Outcome => ({ kind: 'finished', checks, screens });

/** Never rejects. */
async function runCheck(
  deps: QaReadinessDeps,
  args: StartQaReadinessArgs,
  id: string,
  abort: AbortController,
  use: QaReadinessSeams,
): Promise<void> {
  const { org, project } = args;
  const { signal } = abort;
  const held: HeldQaResources = { environments: null, environmentIds: [], openQaRunId: null };

  let last = '';
  const publish = () => {
    try {
      const row = readRow(org, id);
      // Clients of another org could have a project with the same id.
      if (!row || getDb() !== org.db) return;
      const check = viewCheck(org, row);
      const text = JSON.stringify(check);
      if (text === last) return;
      last = text;
      deps.broadcast({
        type: 'qa_update',
        projectId: project.id,
        action: QA_READINESS_EVENT_ACTION,
        check,
      });
    } catch (err) {
      console.error(`[qa-readiness] sending the state of check ${id} failed:`, err);
    }
  };
  const timer = setInterval(publish, use.progressIntervalMs);
  timer.unref?.();

  let outcome: Outcome | 'cancelled';
  let qaRunId: string | null = null;
  /** What the last visit saw of each account. */
  let logins: QaLoginObservation[] = [];
  try {
    // The caller gets the row before anything else happens.
    await Promise.resolve();
    publish();
    outcome = await perform();
  } catch (err) {
    if (signal.aborted) outcome = 'cancelled';
    else if (err instanceof CannotVerify) outcome = couldNot(err.code, err.message);
    else if (err instanceof QaEnvironmentOwnerGoneError)
      outcome = couldNot(err.reason, err.message);
    else {
      console.error(`[qa-readiness] check ${id} failed:`, err);
      outcome = couldNot('error', errorText(err));
    }
  } finally {
    closeRun();
    await finishQaRunVideos([qaRunId]);
    stopHeldEnvironments(held, signal.aborted ? 'cancelled' : 'qa_finished');
    // Also stops an environment whose row was not written yet.
    abort.abort(new Error('the check ended'));
    clearInterval(timer);
  }
  try {
    const finished_at = Date.now();
    if (outcome === 'cancelled') updateRunning(org, id, { status: 'cancelled', finished_at });
    else if (outcome.kind === 'could_not_check') {
      updateRunning(org, id, {
        status: 'could_not_check',
        error_code: outcome.code,
        error: outcome.message,
        finished_at,
      });
    } else {
      updateRunning(org, id, {
        status: 'finished',
        level: readinessLevel(outcome.checks, hasProductionLikeData(project)),
        checks: JSON.stringify(outcome.checks),
        screens: JSON.stringify(outcome.screens),
        finished_at,
      });
      // The accounts of the project belong to its default branch. A session's own
      // commit can lack one, or have one that is not there yet.
      const known = args.sessionId ? logins.filter((l) => l.refused === null) : logins;
      withDbHandle(org, () => {
        for (const l of known) noteAccountLogin(project.id, l, { runId: qaRunId, at: finished_at });
      });
    }
  } catch (err) {
    // The row stays `running` without an entry here, so the next read ends it.
    console.error(`[qa-readiness] storing the result of check ${id} failed:`, err);
  } finally {
    live.delete(id);
    publish();
  }

  function closeRun(): void {
    closeHeldQaRun({
      org,
      deps,
      projectId: project.id,
      held,
      closeBrowser: use.closeBrowser,
    });
  }

  async function perform(): Promise<Outcome> {
    signal.throwIfAborted();
    const reading = await unlessAborted(use.readSetup(project, args.commit, org), signal);
    const fingerprint = await unlessAborted(
      qaSetupFingerprint(project, reading, args.commit, org),
      signal,
    );
    updateRunning(org, id, { fingerprint });
    const { setup, preview } = reading;
    const missing = setup.gaps.find((g) => g.code === 'no_environment');
    if (missing) {
      return finished(
        judgeMissingEnvironment(
          missing.message,
          'Set up a dev server in Previews, or add a preview stack in Deployments.',
        ),
      );
    }
    if (setup.configError) {
      return finished(
        judgeMissingEnvironment(
          `The preview settings are invalid. ${setup.configError}`,
          'Correct the `preview:` block in .agent-hub/deploy.yaml, or the saved Deployments settings.',
        ),
      );
    }
    const { environment } = setup;
    if (setup.gaps.length > 0 || !environment) {
      return couldNot('setup_incomplete', setup.gaps.map((g) => g.message).join(' '));
    }

    const environments = withDbHandle(org, use.environments);
    held.environments = environments;
    updateRunning(org, id, { step: 'boot' });
    publish();
    let booted = 0;
    const boot = () =>
      bootQaEnvironment(
        environments,
        {
          ownerKind: 'readiness_check',
          runId: id,
          sessionId: args.sessionId,
          project,
          environment,
          sourcePath: args.commit.repoPath,
          headSha: args.commit.headSha,
          attempt: ++booted,
          qaTimeoutMinutes: Math.ceil(use.timeoutMs / 60_000),
        },
        held,
        signal,
      );
    const seedSteps = seedStepNames(project, environment === 'preview' ? preview : null);
    const candidates = mainScreenCandidates(
      await unlessAborted(use.readFeatures(args.commit), signal),
    );

    let env: QaEnvironment = await boot();
    for (;;) {
      // Before the status is judged: a stop on purpose is not a lost machine.
      if (env.stopReason === 'stopped_by_admin') {
        return couldNot('environment_stopped', 'An admin stopped the QA environment.');
      }
      const usable = judgeQaEnvironment(env.status, booted);
      if (usable === 'app_failed') {
        const log = redact(createQaEnvironmentStore(org.db).readLog(env.id));
        const failure = describeBootFailure(env.detail && redact(env.detail), log);
        return finished(judgeBootFailure(failure, seedSteps));
      }
      if (usable === 'lost') {
        return couldNot(
          'environment_lost',
          `The QA environment was lost ${booted} times. ${env.detail ?? ''}`.trim(),
        );
      }
      if (usable === 'replace') {
        env = await boot();
        continue;
      }
      updateRunning(org, id, { step: 'test' });
      publish();
      const seen = await lookAround(env);
      if (seen.outcome.kind === 'finished') {
        // Everything was seen working, whatever became of the machine since.
        const bad = ['failed', 'warning'];
        if (!seen.outcome.checks.some((c) => bad.includes(c.status))) return seen.outcome;
      }
      // Anything else only counts if the environment outlived the visit. If
      // not, the top of the loop decides, as for one that never came up.
      env = await refreshQaEnvironment(environments, env, signal);
      if (env.status === 'ready') return seen.outcome;
    }

    /** One QA run over a fresh plan. */
    async function lookAround(at: QaEnvironment): Promise<{ outcome: Outcome }> {
      logins = [];
      const accounts = withDbHandle(org, () =>
        pickReadinessAccounts(
          listFinalizeQaAccounts(project.id),
          refusedQaLogins(project.id).map((l) => l.accountId),
        ),
      );
      const { plan, cases } = createReadinessPlan(org, {
        accounts,
        projectId: project.id,
        startedBy: args.ownerUserId,
        candidates,
      });
      updateRunning(org, id, { plan_id: plan.id });
      const limit = new AbortController();
      let clock: NodeJS.Timeout | undefined;
      try {
        const run = await runHeldQaRun({
          org,
          deps,
          use,
          plan,
          opts: {
            scope: 'full',
            environmentId: at.id,
            startedBy: args.ownerUserId,
            ownerUserId: args.ownerUserId,
            seedNote: READINESS_SEED_NOTE,
          },
          held,
          signal: AbortSignal.any([signal, limit.signal]),
          onCreated: (created) => {
            qaRunId = created.id;
            updateRunning(org, id, { qa_run_id: created.id });
          },
          onStarted: () => (clock = setTimeout(() => limit.abort(), use.timeoutMs)),
        });
        signal.throwIfAborted();
        const evidence = await readinessEvidence(plan.id, 'sign_in');
        const screensEvidence = await readinessEvidence(plan.id, 'main_screens');
        const notes = new Map(
          run.qaRunId
            ? org.stmts.listQaResultsByRun.all(run.qaRunId).map((r) => [r.case_id, r.notes])
            : [],
        );
        const others = readOtherAccountsAnswer(notes.get(cases.other_accounts));
        // Only what was written about them: a short password can be part of an id.
        const facts: QaReadinessFacts = {
          seedSteps,
          needsSeedCommand: environment === 'dev_server' && seedSteps.length === 0,
          accounts,
          signIn: redactDeep(readSignInAnswer(notes.get(cases.sign_in))),
          others: others && {
            accounts: others.accounts.map((a) => ({ ...a, message: redactDeep(a.message) })),
          },
          screens: redactDeep(readScreensAnswer(notes.get(cases.main_screens))),
          evidence: redactDeep(evidence),
          screensEvidence: redactDeep(screensEvidence),
        };
        const verdict = judgeReadiness(facts);
        if (verdict.kind === 'judged') {
          logins = loginsSeen(facts, verdict.checks, readinessCredentials(plan.id));
          return { outcome: finished(verdict.checks, verdict.screens) };
        }
        if (limit.signal.aborted) {
          const minutes = Math.ceil(use.timeoutMs / 60_000);
          return {
            outcome: couldNot('timeout', `The QA agent did not finish within ${minutes} minutes.`),
          };
        }
        return {
          outcome: run.stop
            ? couldNot(run.stop.code, run.stop.reason)
            : couldNot('agent_stopped', 'The QA agent stopped before it had looked at everything.'),
        };
      } finally {
        clearTimeout(clock);
        closeRun();
        closeReadinessPlan(plan.id);
      }
    }
  }

  function redact(text: string): string {
    return redactQaSecrets(
      text,
      withDbHandle(org, () => loadQaProjectPasswords(project.id)),
    );
  }

  /** What the agent wrote and the app answered can repeat a test account's password. */
  function redactDeep<T>(value: T): T {
    if (typeof value === 'string') return redact(value) as T;
    if (Array.isArray(value)) return value.map(redactDeep) as T;
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T;
  }
}

/** Which accounts signed in and which the app refused. Broken logins say nothing about either. */
function loginsSeen(
  facts: QaReadinessFacts,
  checks: readonly QaReadinessCheckResult[],
  credentials: ReadonlyMap<string, string>,
): QaLoginObservation[] {
  const { main } = facts.accounts;
  const signIn = checks.find((c) => c.id === 'sign_in');
  const seen = (accountId: string, refused: string | null): QaLoginObservation => ({
    accountId,
    refused,
    credentials: credentials.get(accountId) ?? '',
  });
  const own: QaLoginObservation[] = [];
  if (main && signIn?.status === 'passed') own.push(seen(main.id, null));
  if (main && signIn?.blocker === 'wrong_password') {
    own.push(seen(main.id, describeRefusal(facts.evidence, facts.signIn?.message ?? null)));
  }
  return [
    ...own,
    ...(facts.others?.accounts ?? []).flatMap((a) =>
      a.result === 'broken'
        ? []
        : [seen(a.id, a.result === 'refused' ? describeRefusal(null, a.message ?? null) : null)],
    ),
  ];
}

// --- Reading the result -----------------------------------------------------

export async function isOnBranch(tip: QaSetupCommit, sha: string): Promise<boolean> {
  try {
    await worktreeGitRunner(tip.repoPath)(['merge-base', '--is-ancestor', sha, tip.headSha]);
    return true;
  } catch {
    return false;
  }
}

/** Give session results whose work is on the default branch now to the project. */
async function promoteMerged(
  org: DbHandle,
  project: Project,
  tip: QaSetupCommit | null,
  fingerprint: string,
): Promise<void> {
  if (!tip) return;
  // Only the last word of each session, and only if it is newer than what counts now.
  const rows = org.db
    .prepare(
      `SELECT * FROM qa_readiness_checks AS c
        WHERE project_id = @project AND status = 'finished'
          AND session_id IS NOT NULL AND promoted_at IS NULL
          AND finished_at = (SELECT MAX(finished_at) FROM qa_readiness_checks
                              WHERE session_id = c.session_id AND status = 'finished')
          AND finished_at > COALESCE(
            (SELECT MAX(finished_at) FROM qa_readiness_checks
              WHERE project_id = @project AND status = 'finished'
                AND (session_id IS NULL OR promoted_at IS NOT NULL)), 0)`,
    )
    .all({ project: project.id }) as QaReadinessCheckRow[];
  for (const row of rows) {
    const mergedAt = withDbHandle(org, () =>
      sessionMergedAt({ id: row.session_id!, worktree_branch: row.branch }, project),
    );
    const landed =
      (await isOnBranch(tip, row.head_sha)) ||
      (mergedAt !== null && mergedAt >= row.finished_at! && row.fingerprint === fingerprint);
    if (!landed) continue;
    org.db
      .prepare('UPDATE qa_readiness_checks SET promoted_at = ? WHERE id = ?')
      .run(Date.now(), row.id);
  }
}

/**
 * How ready the project is. With `session`, the result of that session's own
 * commit instead; whether QA can be turned on is still about the default branch.
 */
export async function loadQaReadiness(
  org: DbHandle,
  project: Project,
  session?: { id: string; commit: QaSetupCommit | null },
): Promise<QaReadinessState> {
  endInterrupted(org);
  const fingerprintAt = async (commit: QaSetupCommit | null) =>
    qaSetupFingerprint(project, await readFinalizeQaSetup(project, commit, org), commit, org);
  const tip = await defaultBranchCommit(project);
  const current = await fingerprintAt(tip);
  await promoteMerged(org, project, tip, current);

  const newest = (where: string, params: Record<string, unknown> = {}) =>
    org.db
      .prepare(
        `SELECT * FROM qa_readiness_checks WHERE project_id = @project AND ${where}
          ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
      )
      .get({ project: project.id, ...params }) as QaReadinessCheckRow | undefined;
  const OWN = '(session_id IS NULL OR promoted_at IS NOT NULL)';
  const own = newest(`status = 'finished' AND ${OWN}`);
  const ownCheck = own ? viewCheck(org, own) : null;

  const scope = session ? 'session_id = @session' : OWN;
  const params = session ? { session: session.id } : {};
  const result = session ? newest(`status = 'finished' AND ${scope}`, params) : own;
  const attempt = newest(`status != 'running' AND ${scope}`, params);
  const running = runningRow(org, project.id);
  const expected = session ? await fingerprintAt(session.commit) : current;
  const brokenLogins = withDbHandle(org, () => refusedQaLogins(project.id)).filter(
    (l) => !!result && l.at > result.finished_at!,
  );
  return {
    level: result?.level ?? null,
    outOfDate: (!!result && result.fingerprint !== expected) || brokenLogins.length > 0,
    brokenLogins: brokenLogins.map(({ accountId, label, detail, at }) => ({
      accountId,
      label,
      detail,
      at,
    })),
    result: result ? viewCheck(org, result) : null,
    running: running ? viewCheck(org, running) : null,
    lastAttempt: attempt ? viewCheck(org, attempt) : null,
    canTurnOn: isQaTestable(ownCheck?.level),
    gap: qaReadinessGap(ownCheck),
  };
}

/** One check, whatever became of it. Null when it does not exist. */
export function readQaReadinessCheck(org: DbHandle, id: string): QaReadinessCheck | null {
  endInterrupted(org);
  const row = readRow(org, id);
  return row ? viewCheck(org, row) : null;
}

/** The screenshot's artifact id, when it belongs to a result of this project's check. */
export function findQaReadinessScreenshot(
  org: DbHandle,
  projectId: string,
  checkId: string,
  artifactId: string,
): string | null {
  const row = readRow(org, checkId);
  if (!row || row.project_id !== projectId) return null;
  const screens = JSON.parse(row.screens) as QaReadinessScreen[];
  return screens.some((s) => s.screenshotArtifactId === artifactId) ? artifactId : null;
}

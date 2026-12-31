/**
 * Declarative `github_workflow` deploy.yaml step.
 *
 * A deploy step normally runs a verbatim shell command (`run:`). Adds an
 * alternative step shape that DISPATCHES a GitHub Actions workflow and
 * then POLLS the resulting run to completion, so a deploy that "kicks off a
 * GitHub Action" actually waits for that action to succeed or fail (instead of
 * returning the moment `gh workflow run` queues it) and surfaces the run's URL +
 * conclusion on the Deployments page.
 *
 * Wire format (inside a deploy.yaml environment's `steps:` list):
 *
 *   - name: Release
 *     github_workflow:
 *       workflow: release-all.yml        # filename or numeric id (required)
 *       ref: main                         # REQUIRED branch/tag (NOT a commit SHA)
 *       inputs:                           # optional workflow_dispatch inputs
 *         bump: patch
 *       poll_interval_seconds: 10         # optional (default 10, 5..300)
 *
 * `ref` is required and must be a branch or tag: GitHub `workflow_dispatch` only
 * accepts a branch/tag for its `ref` (a commit SHA is rejected), and a deploy's
 * ref is frequently a resolved SHA — so there is intentionally no deploy-ref
 * default.
 *
 * Design: the step is COMPILED to a `run` bash script at config-parse time (see
 * {@link compileGithubWorkflowRun}) and then executed through the exact same
 * RunnerBackend lease / timeout / output-tail machinery as any other step — the
 * `gh` CLI, the initiating user's GitHub token, and `GH_REPO` are already wired
 * into a deploy step's env by the orchestrator. The compiled script:
 *
 *   1. dispatches the workflow against the configured branch/tag
 *      (`gh workflow run --ref <ref>`),
 *   2. resolves the resulting run id from the run URL `gh workflow run` prints,
 *      or, on a `gh` that prints none, as the newest `workflow_dispatch` run on
 *      the ref that is not in a pre-dispatch id snapshot,
 *   3. watches it to completion (`gh run watch --exit-status`), so the step's
 *      exit code MIRRORS the workflow conclusion (fail-fast still applies),
 *      re-printing the marker below as jobs fail, and
 *   4. prints a {@link GITHUB_RUN_MARKER} line carrying the run id / url /
 *      conclusion as compact JSON, which the orchestrator parses out of the
 *      step output tail and persists on the `deployment_steps` row.
 *
 * Everything here is config in → validated spec / bash string out, and
 * tail lines in → parsed result out. No runner, container, or real `gh`.
 */
import { DeployConfigError } from './deploy-config-error.js';

/** Parsed, validated `github_workflow:` step configuration. */
export interface GithubWorkflowStepSpec {
  /** Workflow filename (e.g. `release.yml`) or numeric id. Required. */
  workflow: string;
  /**
   * Branch or tag name to dispatch against. REQUIRED — GitHub `workflow_dispatch`
   * does not accept a commit SHA, and the deploy ref is often a resolved SHA, so
   * there is intentionally no deploy-ref default.
   */
  ref: string;
  /** `workflow_dispatch` inputs (string → string). */
  inputs?: Record<string, string>;
  /** Seconds between run-status polls (default 10, clamped 5..300). */
  pollIntervalSeconds?: number;
}

/** Marker prefix the compiled script prints so the orchestrator can recover run info. */
export const GITHUB_RUN_MARKER = '::agent-hub-github-run::';

/**
 * Marker prefix the compiled script prints on a SUCCESSFUL run so the orchestrator
 * can record the release version the workflow published. A release workflow that
 * bumps the version and tags a release produces a new GitHub release; capturing its
 * tag lets the Deployments UI show `v2.31.18` instead of the deploy's commit SHA.
 */
export const GITHUB_RELEASE_VERSION_MARKER = '::agent-hub-release-version::';

export const GITHUB_WORKFLOW_POLL_DEFAULT_SECONDS = 10;
export const GITHUB_WORKFLOW_POLL_MIN_SECONDS = 5;
export const GITHUB_WORKFLOW_POLL_MAX_SECONDS = 300;

/** Floor between run-marker refreshes during the watch; each one costs GitHub API calls. */
export const GITHUB_RUN_REFRESH_MIN_SECONDS = 30;

const SUPPORTED_GITHUB_WORKFLOW_KEYS = new Set([
  'workflow',
  'ref',
  'inputs',
  'poll_interval_seconds',
]);

/** Recovered GitHub Actions run info parsed from a {@link GITHUB_RUN_MARKER} line. */
export interface GithubRunResult {
  runId: string | null;
  url: string | null;
  status: string | null;
  conclusion: string | null;
  workflowName: string | null;
  displayTitle: string | null;
  /** Jobs GitHub reported as `failure` or `timed_out`, with their html links. */
  failedJobs: GithubFailedJob[];
}

export interface GithubFailedJob {
  name: string;
  url: string | null;
  conclusion: string | null;
}

/** Cap on failed jobs carried in one marker line so the output tail stays small. */
export const GITHUB_RUN_MARKER_MAX_FAILED_JOBS = 5;

export interface GithubWorkflowResumeSpec {
  runId?: string | null;
  workflow?: string | null;
  ref?: string | null;
  createdAfter?: string | null;
  pollIntervalSeconds?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate the raw `github_workflow:` mapping for a step. Throws
 * {@link DeployConfigError} with a stable `reason` on any malformed input.
 */
export function parseGithubWorkflowStepConfig(raw: unknown, where: string): GithubWorkflowStepSpec {
  if (!isPlainObject(raw)) {
    throw new DeployConfigError(
      'invalid_github_workflow',
      `${where}: "github_workflow" must be a mapping.`,
    );
  }
  for (const key of Object.keys(raw)) {
    if (!SUPPORTED_GITHUB_WORKFLOW_KEYS.has(key)) {
      throw new DeployConfigError(
        'unknown_key',
        `${where} github_workflow: unknown key "${key}". Allowed: ${[
          ...SUPPORTED_GITHUB_WORKFLOW_KEYS,
        ].join(', ')}.`,
      );
    }
  }

  const { workflow, ref, inputs } = raw;
  if (typeof workflow !== 'string' || workflow.trim() === '') {
    throw new DeployConfigError(
      'missing_workflow',
      `${where} github_workflow: "workflow" is required and must be a non-empty string.`,
    );
  }
  // `ref` is REQUIRED and must be a branch or tag name. GitHub's
  // `workflow_dispatch` only accepts a branch/tag for its `ref` — a commit SHA
  // is rejected with 422 "No ref found for: <sha>", and `gh run list --branch
  // <sha>` matches nothing. We deliberately do NOT default to the deploy ref:
  // production deploys run against a resolved commit SHA, so that default would
  // silently fail. The author must name the branch/tag to dispatch.
  if (typeof ref !== 'string' || ref.trim() === '') {
    throw new DeployConfigError(
      'missing_workflow_ref',
      `${where} github_workflow: "ref" is required and must be a branch or tag name ` +
        `(GitHub workflow_dispatch does not accept a commit SHA).`,
    );
  }

  let parsedInputs: Record<string, string> | undefined;
  if (inputs !== undefined) {
    if (!isPlainObject(inputs)) {
      throw new DeployConfigError(
        'invalid_workflow_inputs',
        `${where} github_workflow: "inputs" must be a mapping of string keys to scalar values.`,
      );
    }
    // Null prototype: input names are user-supplied and `__proto__` is a valid one.
    parsedInputs = Object.create(null) as Record<string, string>;
    for (const [key, value] of Object.entries(inputs)) {
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
        throw new DeployConfigError(
          'invalid_workflow_inputs',
          `${where} github_workflow: input key "${key}" must match [A-Za-z_][A-Za-z0-9_-]*.`,
        );
      }
      if (typeof value === 'string') parsedInputs[key] = value;
      else if (typeof value === 'number' || typeof value === 'boolean') {
        parsedInputs[key] = String(value);
      } else {
        throw new DeployConfigError(
          'invalid_workflow_inputs',
          `${where} github_workflow: input "${key}" must be a string, number, or boolean.`,
        );
      }
    }
  }

  const pollRaw = raw['poll_interval_seconds'];
  let pollIntervalSeconds: number | undefined;
  if (pollRaw !== undefined) {
    if (typeof pollRaw !== 'number' || !Number.isFinite(pollRaw) || !Number.isInteger(pollRaw)) {
      throw new DeployConfigError(
        'invalid_workflow_poll',
        `${where} github_workflow: "poll_interval_seconds" must be an integer.`,
      );
    }
    if (pollRaw < GITHUB_WORKFLOW_POLL_MIN_SECONDS || pollRaw > GITHUB_WORKFLOW_POLL_MAX_SECONDS) {
      throw new DeployConfigError(
        'invalid_workflow_poll',
        `${where} github_workflow: "poll_interval_seconds" must be between ${GITHUB_WORKFLOW_POLL_MIN_SECONDS} and ${GITHUB_WORKFLOW_POLL_MAX_SECONDS}.`,
      );
    }
    pollIntervalSeconds = pollRaw;
  }

  return {
    workflow: workflow.trim(),
    ref: ref.trim(),
    ...(parsedInputs ? { inputs: parsedInputs } : {}),
    ...(pollIntervalSeconds !== undefined ? { pollIntervalSeconds } : {}),
  };
}

/** POSIX single-quote a value for safe interpolation into the generated bash. */
function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `gh` call printing the run and its failed jobs as one line of marker JSON. */
function githubRunViewLines(): [string, string] {
  return [
    `gh run view "\${RUN_ID}" --json databaseId,url,status,conclusion,workflowName,displayTitle,jobs \\`,
    `  --jq '{runId:(.databaseId|tostring),url:.url,status:.status,conclusion:.conclusion,workflowName:.workflowName,displayTitle:.displayTitle,failedJobs:([.jobs[]? | select(.conclusion == "failure" or .conclusion == "timed_out") | {name:.name,url:.url,conclusion:.conclusion}] | .[:${GITHUB_RUN_MARKER_MAX_FAILED_JOBS}])}' 2>/dev/null`,
  ];
}

function githubRunMarkerLines(fallbackStatus: string): string[] {
  const [view, jq] = githubRunViewLines();
  return [
    `MARKER_JSON="$(${view}`,
    `${jq} || printf '{"runId":"%s","status":"${fallbackStatus}"}' "\${RUN_ID}")"`,
    `echo "${GITHUB_RUN_MARKER}\${MARKER_JSON}"`,
  ];
}

/**
 * Keep the run marker current while `gh run watch` blocks. The deployment
 * deadline SIGKILLs this script, so whatever it printed last is all a timeout
 * error can report: without a refresh, a job that failed mid-watch is missing.
 *
 * Prints only when the marker changed, and nothing when the lookup fails, so a
 * good marker is never replaced by an empty one. SIGKILL gives no chance to
 * clean up, hence the check that the script is still alive (`$$` stays the
 * parent's pid in a subshell).
 */
function githubRunRefreshLines(): string[] {
  const [view, jq] = githubRunViewLines();
  return [
    `REFRESH=$(( POLL > ${GITHUB_RUN_REFRESH_MIN_SECONDS} ? POLL : ${GITHUB_RUN_REFRESH_MIN_SECONDS} ))`,
    `(`,
    `  LAST_JSON="\${MARKER_JSON}"`,
    `  while sleep "\${REFRESH}" >/dev/null 2>&1 && kill -0 "$$" 2>/dev/null; do`,
    `    NEXT_JSON="$(${view}`,
    `    ${jq})" || continue`,
    `    if [ -z "\${NEXT_JSON}" ] || [ "\${NEXT_JSON}" = "\${LAST_JSON}" ]; then continue; fi`,
    `    LAST_JSON="\${NEXT_JSON}"`,
    `    echo "${GITHUB_RUN_MARKER}\${NEXT_JSON}"`,
    `  done`,
    `) &`,
    `REFRESH_PID=$!`,
  ];
}

function githubRunStateLines(): string[] {
  return [
    `RUN_STATUS="$(gh run view "\${RUN_ID}" --json status --jq '.status // ""' 2>/dev/null || true)"`,
    `RUN_CONCLUSION="$(gh run view "\${RUN_ID}" --json conclusion --jq '.conclusion // ""' 2>/dev/null || true)"`,
  ];
}

// Emitted only on a SUCCESSFUL run that ACTUALLY PUBLISHED a new release. A
// release workflow bumps the version and publishes a tagged GitHub release; we
// want to capture the tag THIS run created — not the repo's newest pre-existing
// release. So we diff the release tags against the pre-dispatch `PRE_RELEASE_TAGS`
// snapshot (same technique as run-id resolution) and pick the newest tag that did
// NOT exist before dispatch. If the run created no release (e.g. a dev rollout
// workflow that publishes nothing), the diff is empty and NO marker is printed —
// so a non-release step never stamps a stale/unrelated version onto the deploy.
//
// `gh run watch` has already returned (run completed) by the time these run, so a
// just-published release is visible. Best-effort — a repo with no releases, or
// `gh` without release read scope, simply prints no marker and the UI falls back
// to the short commit hash. Concurrency caveat mirrors run-id resolution: same-env
// deploys are serialized by the environment lock, so the snapshot isolates THIS
// deploy's new release; two different-env deploys publishing the same new tag
// within the window share the residual ambiguity "newest-not-in-snapshot" carries.
//
// Requires `PRE_RELEASE_TAGS` to be defined (a JSON array, or empty when the
// snapshot could not be read, which prints no marker) — it is only spliced
// into the dispatch path, which snapshots it before dispatch.
function githubReleaseVersionMarkerLines(): string[] {
  return [
    `REL_TAG=""`,
    `if [ -n "\${PRE_RELEASE_TAGS}" ]; then`,
    `  REL_TAG="$(gh release list --limit 100 --json tagName,createdAt \\`,
    `    --jq "[.[] | select([.tagName] | inside(\${PRE_RELEASE_TAGS}) | not)] | sort_by(.createdAt) | last | .tagName // empty" 2>/dev/null || true)"`,
    `fi`,
    `if [ -n "\${REL_TAG}" ]; then echo "${GITHUB_RELEASE_VERSION_MARKER}\${REL_TAG}"; fi`,
  ];
}

function githubWorkflowWatchLines(context: string, captureReleaseVersion: boolean): string[] {
  // Only the dispatch path snapshots PRE_RELEASE_TAGS, so only it can safely
  // diff for a newly-published release. The resume/recovery path has no
  // pre-dispatch snapshot (the Hub restarted mid-run), so it never captures a
  // version — better to show the short SHA than risk stamping a stale one.
  const releaseMarker = captureReleaseVersion
    ? githubReleaseVersionMarkerLines().map((line) => `  ${line}`)
    : [];
  return [
    ...githubRunMarkerLines('queued'),
    `echo "Watching workflow run \${RUN_ID} ..."`,
    `set +e`,
    ...githubRunRefreshLines(),
    `gh run watch "\${RUN_ID}" --interval "\${POLL}" --exit-status`,
    `WATCH_EXIT=$?`,
    `kill "\${REFRESH_PID}" 2>/dev/null`,
    `wait "\${REFRESH_PID}" 2>/dev/null`,
    `set -e`,
    ...githubRunMarkerLines('unknown'),
    ...githubRunStateLines(),
    `if [ "\${WATCH_EXIT}" -ne 0 ] && [ -n "\${RUN_STATUS}" ] && [ "\${RUN_STATUS}" != "completed" ]; then`,
    `  echo "${context}: gh run watch exited \${WATCH_EXIT} while run \${RUN_ID} was \${RUN_STATUS:-unknown}; polling run status directly" >&2`,
    `  while [ -n "\${RUN_STATUS}" ] && [ "\${RUN_STATUS}" != "completed" ]; do`,
    `    sleep "\${POLL}"`,
    ...githubRunMarkerLines('unknown'),
    ...githubRunStateLines(),
    `  done`,
    `fi`,
    `if [ "\${WATCH_EXIT}" -eq 0 ]; then`,
    ...releaseMarker,
    `  exit 0`,
    `fi`,
    `if [ "\${RUN_STATUS}" = "completed" ] && [ "\${RUN_CONCLUSION}" = "success" ]; then`,
    ...releaseMarker,
    `  exit 0`,
    `fi`,
    `echo "${context}: run \${RUN_ID} did not succeed (status \${RUN_STATUS:-unknown}, conclusion \${RUN_CONCLUSION:-unknown}, watch exit \${WATCH_EXIT})" >&2`,
    `exit 1`,
  ];
}

/**
 * Compile a {@link GithubWorkflowStepSpec} into the `run` bash script the
 * orchestrator executes via `bash -euo pipefail -c <run>`. `spec.ref` is a
 * required branch/tag (the parser enforces it), so the dispatch ref is baked in
 * at compile time.
 */
export function compileGithubWorkflowRun(spec: GithubWorkflowStepSpec): string {
  const poll = spec.pollIntervalSeconds ?? GITHUB_WORKFLOW_POLL_DEFAULT_SECONDS;
  const workflowQ = shSingleQuote(spec.workflow);
  const refQ = shSingleQuote(spec.ref);
  const inputFlags = Object.entries(spec.inputs ?? {})
    .map(([key, value]) => ` -f ${shSingleQuote(`${key}=${value}`)}`)
    .join('');

  // Run-id resolution: `gh workflow run` prints the URL of the run it created
  // (gh >= 2.87), which is exact, so it wins. An older `gh` prints none; for it we
  // snapshot the EXISTING run ids for this workflow+ref BEFORE dispatch, then poll
  // for a run id that was NOT in that set (newest first). That diff is independent
  // of any wall clock on purpose: comparing a runner-local `date` against GitHub's
  // `createdAt` breaks under clock skew (a lagging GitHub clock filters out the
  // just-created run and the step fails while the workflow actually ran).
  //
  // A snapshot that could not be read must never be treated as empty: every old
  // run would then count as new, and the step would report an earlier run's result.
  // So it is retried, and the step stops before dispatching if it stays unreadable.
  //
  // Concurrency of the diff: deploys of one (project, environment) are serialized
  // by the environment lock. Two deploys in DIFFERENT environments dispatching the
  // SAME workflow+branch within the poll window can still pick each other's run.
  return [
    `set -euo pipefail`,
    `WORKFLOW=${workflowQ}`,
    `REF=${refQ}`,
    `POLL=${poll}`,
    // Snapshot pre-existing run ids (JSON array) so we can identify the new run.
    `PRE_RUN_IDS=""`,
    `for ATTEMPT in 1 2 3; do`,
    `  PRE_RUN_IDS="$(gh run list --workflow "\${WORKFLOW}" --branch "\${REF}" --event workflow_dispatch \\`,
    `    --limit 100 --json databaseId --jq '[.[].databaseId]')" || PRE_RUN_IDS=""`,
    `  if [ -n "\${PRE_RUN_IDS}" ]; then break; fi`,
    `  if [ "\${ATTEMPT}" -lt 3 ]; then sleep 2; fi`,
    `done`,
    `if [ -z "\${PRE_RUN_IDS}" ]; then`,
    `  echo "github_workflow step: could not list existing runs of \${WORKFLOW} on \${REF}, so the new run could not be told apart from an earlier one. Nothing was dispatched; deploy again." >&2`,
    `  exit 1`,
    `fi`,
    // Snapshot pre-existing release tags (JSON array) so a successful run can tell
    // whether IT published a new release (vs. reporting a stale pre-existing one).
    // Empty means unreadable, and then no version is reported.
    `PRE_RELEASE_TAGS="$(gh release list --limit 100 --json tagName --jq '[.[].tagName]' 2>/dev/null)" || PRE_RELEASE_TAGS=""`,
    `echo "Dispatching workflow \${WORKFLOW} on \${REF} ..."`,
    `DISPATCH_EXIT=0`,
    `DISPATCH_OUTPUT="$(gh workflow run "\${WORKFLOW}" --ref "\${REF}"${inputFlags} 2>&1)" || DISPATCH_EXIT=$?`,
    `if [ -n "\${DISPATCH_OUTPUT}" ]; then echo "\${DISPATCH_OUTPUT}"; fi`,
    `if [ "\${DISPATCH_EXIT}" -ne 0 ]; then exit "\${DISPATCH_EXIT}"; fi`,
    `RUN_ID=""`,
    `if [[ "\${DISPATCH_OUTPUT}" =~ /actions/runs/([0-9]+) ]]; then RUN_ID="\${BASH_REMATCH[1]}"; fi`,
    `for _ in $(seq 1 30); do`,
    `  if [ -n "\${RUN_ID}" ]; then break; fi`,
    // Newest run id that did NOT exist before our dispatch.
    `  RUN_ID="$(gh run list --workflow "\${WORKFLOW}" --branch "\${REF}" --event workflow_dispatch \\`,
    `    --limit 100 --json databaseId,createdAt \\`,
    `    --jq "[.[] | select([.databaseId] | inside(\${PRE_RUN_IDS}) | not)] | sort_by(.createdAt) | last | .databaseId // empty" 2>/dev/null || true)"`,
    `  if [ -z "\${RUN_ID}" ]; then sleep 2; fi`,
    `done`,
    `if [ -z "\${RUN_ID}" ]; then`,
    `  echo "github_workflow step: could not resolve a workflow run for \${WORKFLOW} on \${REF} after dispatch" >&2`,
    `  exit 1`,
    `fi`,
    ...githubWorkflowWatchLines('github_workflow step', true),
  ].join('\n');
}

/**
 * Compile a no-dispatch recovery script for a workflow step whose Hub poller was
 * interrupted. If a run id was already persisted, watch that run directly. For
 * legacy rows that predate early run-id persistence, rediscover the newest
 * matching workflow_dispatch run after the deployment was created, then watch it.
 */
export function compileGithubWorkflowResumeRun(spec: GithubWorkflowResumeSpec): string {
  const poll = spec.pollIntervalSeconds ?? GITHUB_WORKFLOW_POLL_DEFAULT_SECONDS;
  const runId = spec.runId?.trim();
  const workflow = spec.workflow?.trim();
  const ref = spec.ref?.trim();
  const createdAfter = spec.createdAfter?.trim();
  const lines = [`set -euo pipefail`, `POLL=${poll}`];

  if (runId) {
    lines.push(`RUN_ID=${shSingleQuote(runId)}`);
  } else {
    if (!workflow || !ref) {
      throw new Error('github_workflow recovery requires either runId or workflow/ref');
    }
    lines.push(
      `WORKFLOW=${shSingleQuote(workflow)}`,
      `REF=${shSingleQuote(ref)}`,
      `CREATED_AFTER=${shSingleQuote(createdAfter ?? '')}`,
      `export CREATED_AFTER`,
      `echo "Recovering workflow run \${WORKFLOW} on \${REF} ..."`,
      // Capture the lookup's exit status separately from its output. Folding a
      // `gh` failure (auth / network / rate limit / API error) into `|| true`
      // would make a lookup FAILURE indistinguishable from a CONFIRMED-empty
      // listing — and then we'd wrongly assure the operator that nothing ran.
      // `LOOKUP_OK=0` iff the CLI itself failed.
      `RUN_ID=""`,
      `LOOKUP_OK=1`,
      `for ATTEMPT in $(seq 1 30); do`,
      `  LOOKUP_OK=1`,
      `  RUN_ID="$(gh run list --workflow "\${WORKFLOW}" --branch "\${REF}" --event workflow_dispatch \\`,
      `    --limit 100 --json databaseId,createdAt \\`,
      `    --jq '[.[] | select(.createdAt >= env.CREATED_AFTER)] | sort_by(.createdAt) | last | .databaseId // empty' 2>/dev/null)" || LOOKUP_OK=0`,
      `  if [ "\${LOOKUP_OK}" -eq 1 ] && [ -n "\${RUN_ID}" ]; then break; fi`,
      `  RUN_ID=""`,
      `  if [ "\${ATTEMPT}" -lt 30 ]; then`,
      `    echo "github_workflow recovery: waiting for workflow run (lookup \${ATTEMPT}/30) ..."`,
      `    sleep 2`,
      `  fi`,
      `done`,
      `if [ -z "\${RUN_ID}" ]; then`,
      // After possible delivery, an empty lookup cannot prove dispatch failed.
      // Keep recovery read-only to avoid publishing the release twice.
      `  if [ "\${LOOKUP_OK}" -eq 1 ]; then`,
      // gh succeeded but listed no run at/after CREATED_AFTER. Most likely the Hub
      // was interrupted (self-deploy) before `gh workflow run` created a run — but a
      // just-dispatched run can also be briefly unlistable, so this stays hedged and
      // makes no claim about whether a release ran until the Actions tab is checked.
      `    echo "github_workflow recovery: no workflow_dispatch run for \${WORKFLOW} on \${REF} was listed created at/after \${CREATED_AFTER}, and no GitHub run id was recorded. This does not confirm a release was or was not dispatched: the deployment may have been interrupted before dispatch, or a just-dispatched run can be briefly unlistable. Check the Actions tab for \${WORKFLOW} on \${REF} and re-run the deployment only if no run exists." >&2`,
      `  else`,
      // gh itself failed — empty output proves nothing about dispatch state.
      `    echo "github_workflow recovery: could not query workflow runs for \${WORKFLOW} on \${REF} (gh run list failed); cannot determine whether a release was dispatched. Check the Actions tab for \${WORKFLOW} on \${REF} before re-running the deployment to avoid a duplicate release." >&2`,
      `  fi`,
      `  exit 1`,
      `fi`,
    );
  }

  // Recovery has no pre-dispatch PRE_RELEASE_TAGS snapshot, so it does not
  // capture a release version — the short SHA is safer than a stale guess.
  lines.push(...githubWorkflowWatchLines('github_workflow recovery', false));
  return lines.join('\n');
}

function asNullableString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

/**
 * Recover GitHub Actions run info from a step's output tail by scanning for the
 * LAST {@link GITHUB_RUN_MARKER} line and JSON-parsing its payload. Returns null
 * when no well-formed marker is present (e.g. a plain `run:` step, or a
 * workflow step that failed before dispatch resolved a run).
 */
export function parseGithubRunMarker(tail: string[]): GithubRunResult | null {
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    const idx = line.indexOf(GITHUB_RUN_MARKER);
    if (idx === -1) continue;
    const payload = line.slice(idx + GITHUB_RUN_MARKER.length).trim();
    if (!payload) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return null;
    }
    if (!isPlainObject(parsed)) return null;
    return {
      runId: asNullableString(parsed.runId),
      url: asNullableString(parsed.url),
      status: asNullableString(parsed.status),
      conclusion: asNullableString(parsed.conclusion),
      workflowName: asNullableString(parsed.workflowName),
      displayTitle: asNullableString(parsed.displayTitle),
      failedJobs: parseFailedJobs(parsed.failedJobs),
    };
  }
  return null;
}

function parseFailedJobs(raw: unknown): GithubFailedJob[] {
  if (!Array.isArray(raw)) return [];
  const jobs: GithubFailedJob[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const name = asNullableString(entry.name);
    if (!name) continue;
    jobs.push({
      name,
      url: asNullableString(entry.url),
      conclusion: asNullableString(entry.conclusion),
    });
    if (jobs.length >= GITHUB_RUN_MARKER_MAX_FAILED_JOBS) break;
  }
  return jobs;
}

/**
 * One-line account of what GitHub reported for a dispatched run, for deployment
 * and step error text. Only states facts the run marker carried: returns null
 * for a successful run, or when there is no run id or url to point at. It never
 * guesses why a job failed; the job link is where the cause lives.
 */
export function describeGithubRunOutcome(run: GithubRunResult | null): string | null {
  if (!run || (!run.runId && !run.url)) return null;
  if (run.conclusion === 'success') return null;
  const label = run.runId ? `GitHub workflow run ${run.runId}` : 'GitHub workflow run';
  // The status in a marker can be minutes old (one is printed before the
  // watch starts), so only a conclusion is stated as fact.
  const state = run.conclusion ? `concluded ${run.conclusion}` : 'had not concluded';
  const parts = [`${label} ${state}${run.url ? ` (${run.url})` : ''}`];
  for (const job of run.failedJobs) {
    const verdict = job.conclusion && job.conclusion !== 'failure' ? ` (${job.conclusion})` : '';
    parts.push(`failed job "${job.name}"${verdict}${job.url ? `: ${job.url}` : ''}`);
  }
  return parts.join('; ');
}

/**
 * Recover the published release version from a step's output tail by scanning for
 * the LAST {@link GITHUB_RELEASE_VERSION_MARKER} line. Returns null when no marker
 * is present (a plain `run:` step, a failed workflow, or a repo with no releases).
 */
export function parseReleaseVersionMarker(tail: string[]): string | null {
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    const idx = line.indexOf(GITHUB_RELEASE_VERSION_MARKER);
    if (idx === -1) continue;
    const value = line.slice(idx + GITHUB_RELEASE_VERSION_MARKER.length).trim();
    return value || null;
  }
  return null;
}

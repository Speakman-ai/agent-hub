/**
 * Verification evidence: proof from a dev session that each feature its diff
 * touches still works in the running preview.
 *
 * The agent follows a feature's steps (from `.agent-hub/features.yaml`) in the
 * preview, then records the outcome with the preview tool's `verify` op. That
 * op screenshots the page, stores it as a session artifact, and writes a
 * `verification_evidence` row: feature, proof statements, pass/fail, commit
 * sha and a fingerprint of the feature's changed files.
 *
 * The gate ({@link getSessionVerificationGate}) maps the session's changed
 * files to features and reports, per feature, whether fresh evidence exists
 * and passed. Evidence is fresh when the fingerprint still matches: editing
 * one of the feature's files after verifying makes it stale, committing the
 * same tree does not. The gate is advisory. It feeds the agent's
 * `verify_status` op, the turn-end timeline note, and the REST route Finalize
 * review reads; it never blocks Finalize.
 */
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { isDevServerConfigured } from './dev-server-config.js';
import {
  FEATURE_MAP_RELATIVE_PATH,
  featuresForPath,
  lookupFeature,
  parseFeatureMap,
  type FeatureEntry,
  type FeatureMap,
} from './feature-map.js';
import {
  saveSessionArtifact,
  type SaveSessionArtifactDeps,
} from './artifacts/save-session-artifact.js';
import { sessionWorktreeIoFor } from './session-worktree-io.js';
import { desktopRunnerWorktreeFor } from './desktop-runner/turn-context.js';
import { getLocalPreviewContext } from './desktop-runner/local-preview.js';
import { getDesktopPreviewHub } from './desktop-runner/hub-preview.js';
import type {
  AgentLookup,
  FinalizeRunRow,
  Project,
  PullRequestRow,
  SessionRow,
  Stmts,
} from './types.js';

/**
 * `unverifiable` means the preview cannot exercise the feature (a desktop-only
 * feature in a hosted preview, a preview with no data to load it). It needs a
 * note saying why, does not block the gate and is never a failure.
 */
export type VerificationResult = 'pass' | 'fail' | 'unverifiable';

export interface VerificationEvidenceRow {
  id: string;
  session_id: string;
  artifact_id: string | null;
  feature_id: string;
  feature_name: string;
  /** JSON array of proof statements copied from the feature map. */
  proof: string;
  result: VerificationResult;
  commit_sha: string | null;
  fingerprint: string | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

export interface VerificationEvidence {
  id: string;
  sessionId: string;
  featureId: string;
  featureName: string;
  proof: string[];
  result: VerificationResult;
  commitSha: string | null;
  fingerprint: string | null;
  note: string | null;
  artifactId: string | null;
  /** Relative URL of the screenshot bytes, when one was stored. */
  artifactUrl: string | null;
  createdBy: string | null;
  createdAt: string;
}

export function toVerificationEvidence(row: VerificationEvidenceRow): VerificationEvidence {
  let proof: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.proof);
    if (Array.isArray(parsed)) proof = parsed.filter((p): p is string => typeof p === 'string');
  } catch {
    proof = [];
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    featureId: row.feature_id,
    featureName: row.feature_name,
    proof,
    result: row.result,
    commitSha: row.commit_sha,
    fingerprint: row.fingerprint,
    note: row.note,
    artifactId: row.artifact_id,
    artifactUrl: row.artifact_id
      ? `/api/sessions/${row.session_id}/artifacts/${row.artifact_id}/content`
      : null,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/** Newest first. */
export function listVerificationEvidence(
  stmts: Pick<Stmts, 'getVerificationEvidenceBySession'>,
  sessionId: string,
): VerificationEvidence[] {
  const rows = stmts.getVerificationEvidenceBySession.all(sessionId) as VerificationEvidenceRow[];
  return rows.map(toVerificationEvidence);
}

// Worktree probes

/** The slice of `SessionWorktreeIo` the gate reads. */
export interface VerificationWorktreeIo {
  git(args: string[]): Promise<{ stdout: string; exitCode: number | null }>;
  readFile(relPath: string): Promise<Buffer>;
  exists(relPath: string): Promise<boolean>;
}

export interface ChangedFile {
  path: string;
  deleted: boolean;
}

export interface WorktreeChanges {
  headSha: string | null;
  baseSha: string | null;
  /** The ref the merge base was taken against, when one resolved. */
  baseRef: string | null;
  /** Set when tracked changes could not be listed; `files` then holds untracked files only. */
  baseError: string | null;
  files: ChangedFile[];
}

/** Tried in order when no base ref is configured: the remote's default branch, then the usual names. */
const FALLBACK_BASE_REFS = ['origin/main', 'origin/master'];

async function resolveMergeBase(
  io: VerificationWorktreeIo,
  baseRef: string | undefined,
): Promise<{ ref: string; sha: string } | { error: string }> {
  const candidates: string[] = [];
  if (baseRef) {
    candidates.push(baseRef);
  } else {
    const originHead = await io.git(['rev-parse', '--abbrev-ref', 'origin/HEAD']);
    const ref = originHead.exitCode === 0 ? originHead.stdout.trim() : '';
    if (ref && ref !== 'origin/HEAD') candidates.push(ref);
    for (const r of FALLBACK_BASE_REFS) if (!candidates.includes(r)) candidates.push(r);
  }
  for (const ref of candidates) {
    const mb = await io.git(['merge-base', 'HEAD', ref]);
    const sha = mb.exitCode === 0 ? mb.stdout.trim() : '';
    if (sha) return { ref, sha };
  }
  return {
    error: `no merge base with ${candidates.join(' or ')} (missing ref or shallow clone without a common ancestor)`,
  };
}

/** Split NUL-delimited git output (`-z`). Paths are kept byte-for-byte, never trimmed. */
function splitNul(stdout: string): string[] {
  const parts = stdout.split('\0');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/**
 * Files that differ from the merge base with the comparison branch: committed,
 * staged, unstaged and untracked. Untracked files count because a new
 * component is often the change under test. `baseRef` overrides the branch;
 * by default the remote's default branch is used.
 */
export async function collectWorktreeChanges(
  io: VerificationWorktreeIo,
  baseRef?: string,
): Promise<WorktreeChanges> {
  const head = await io.git(['rev-parse', 'HEAD']);
  const headSha = head.exitCode === 0 ? head.stdout.trim() || null : null;
  const base = await resolveMergeBase(io, baseRef);
  const byPath = new Map<string, ChangedFile>();
  let baseError: string | null = 'error' in base ? base.error : null;
  if (!('error' in base)) {
    const diff = await io.git(['diff', '--name-status', '--no-renames', '-z', base.sha]);
    if (diff.exitCode === 0) {
      // -z output alternates status and path: "M\0path\0D\0other\0".
      const parts = splitNul(diff.stdout);
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const status = parts[i];
        const p = parts[i + 1];
        if (!status || !p) continue;
        byPath.set(p, { path: p, deleted: status.startsWith('D') });
      }
    } else {
      baseError = `git diff against ${base.ref} failed`;
    }
  }
  const untracked = await io.git(['ls-files', '-z', '--others', '--exclude-standard']);
  if (untracked.exitCode === 0) {
    for (const p of splitNul(untracked.stdout)) {
      if (p) byPath.set(p, { path: p, deleted: false });
    }
  }
  const files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  return {
    headSha,
    baseSha: 'error' in base ? null : base.sha,
    baseRef: 'error' in base ? null : base.ref,
    baseError,
    files,
  };
}

/**
 * Hash of the working-tree content of `files`. Stable across a commit of the
 * same tree; changes when any of the files is edited again.
 */
export async function fingerprintFiles(
  io: VerificationWorktreeIo,
  files: ChangedFile[],
): Promise<string> {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const present = sorted.filter((f) => !f.deleted).map((f) => f.path);
  const blobs = new Map<string, string>();
  if (present.length > 0) {
    const r = await io.git(['hash-object', '--', ...present]);
    const lines = r.exitCode === 0 ? r.stdout.trim().split('\n') : [];
    // A constant placeholder for an unreadable file would make the hash stable
    // across edits and pass stale evidence as fresh, so a failed probe throws.
    if (lines.length !== present.length || lines.some((l) => !/^[0-9a-f]{40,64}$/.test(l.trim()))) {
      throw new Error('git hash-object failed for the changed files');
    }
    present.forEach((p, i) => blobs.set(p, lines[i].trim()));
  }
  const h = createHash('sha256');
  for (const f of sorted) h.update(`${f.path}\0${f.deleted ? 'deleted' : blobs.get(f.path)}\n`);
  return h.digest('hex').slice(0, 32);
}

/**
 * Freshness key for one feature's evidence: everything the recorded result
 * depends on. That is the content of the feature's changed files and the
 * feature definition the agent verified against (route, steps, proof, path
 * globs). Changing any of them makes earlier evidence stale.
 */
export async function featureFingerprint(
  io: VerificationWorktreeIo,
  feature: FeatureEntry,
  files: ChangedFile[],
): Promise<string> {
  const definition = JSON.stringify({
    id: feature.id,
    route: feature.route,
    steps: feature.steps,
    proof: feature.proof,
    paths: feature.paths,
  });
  return createHash('sha256')
    .update(definition)
    .update('\0')
    .update(await fingerprintFiles(io, files))
    .digest('hex')
    .slice(0, 32);
}

export type FeatureMapProbe =
  | { kind: 'missing' }
  | { kind: 'invalid'; message: string }
  | { kind: 'ok'; map: FeatureMap };

/** Read the feature map from the session worktree, so an edit to it counts. */
export async function readWorktreeFeatureMap(io: VerificationWorktreeIo): Promise<FeatureMapProbe> {
  // Only a confirmed absence is "no map". A read failure must not pass for a
  // project that opted out, or the gate would skip verification silently.
  let text: string;
  try {
    if (!(await io.exists(FEATURE_MAP_RELATIVE_PATH))) return { kind: 'missing' };
    text = (await io.readFile(FEATURE_MAP_RELATIVE_PATH)).toString('utf8');
  } catch (err) {
    return {
      kind: 'invalid',
      message: `could not read: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const parsed = parseFeatureMap(text);
  return parsed.ok
    ? { kind: 'ok', map: parsed.map }
    : { kind: 'invalid', message: parsed.error.message };
}

// Gate evaluation

export type VerificationSkipReason =
  | 'no_worktree'
  | 'no_preview'
  | 'no_feature_map'
  | 'feature_map_invalid'
  | 'base_unresolved'
  | 'no_mapped_changes'
  | 'shipped';

export type VerificationGateStatus = 'skipped' | 'needs_verification' | 'failed' | 'passed';

export type FeatureVerificationState = 'missing' | 'stale' | 'failed' | 'passed' | 'unverifiable';

export interface FeatureVerification {
  featureId: string;
  featureName: string;
  route: string | null;
  steps: string[];
  proof: string[];
  changedPaths: string[];
  fingerprint: string;
  state: FeatureVerificationState;
  /** Newest evidence for this feature, fresh or not. */
  latest: VerificationEvidence | null;
}

export interface VerificationGate {
  status: VerificationGateStatus;
  skipReason: VerificationSkipReason | null;
  /** One line a human or agent can act on. */
  message: string;
  headSha: string | null;
  features: FeatureVerification[];
  evidence: VerificationEvidence[];
}

const SKIP_MESSAGES: Record<VerificationSkipReason, string> = {
  no_worktree: 'Verification skipped: this session has no worktree.',
  no_preview: 'Verification skipped: this project has no dev preview configured.',
  no_feature_map: `Verification skipped: this project has no ${FEATURE_MAP_RELATIVE_PATH}.`,
  feature_map_invalid: `Verification skipped: ${FEATURE_MAP_RELATIVE_PATH} does not parse.`,
  base_unresolved:
    'Verification skipped: could not list this session’s changes, so changed features are unknown.',
  no_mapped_changes: 'Verification skipped: no changed file maps to a feature in the feature map.',
  shipped: 'Verification skipped: this commit already shipped through Finalize.',
};

export function skippedGate(
  reason: VerificationSkipReason,
  evidence: VerificationEvidence[],
  headSha: string | null = null,
  detail?: string,
): VerificationGate {
  return {
    status: 'skipped',
    skipReason: reason,
    message: detail ? `${SKIP_MESSAGES[reason]} (${detail})` : SKIP_MESSAGES[reason],
    headSha,
    features: [],
    evidence,
  };
}

/** Group changed files under the features that own them. */
export function featuresTouchedBy(
  map: FeatureMap,
  files: ChangedFile[],
): Array<{ feature: FeatureEntry; files: ChangedFile[] }> {
  const out = new Map<string, { feature: FeatureEntry; files: ChangedFile[] }>();
  for (const file of files) {
    for (const feature of featuresForPath(map, file.path)) {
      const entry = out.get(feature.id) ?? { feature, files: [] };
      entry.files.push(file);
      out.set(feature.id, entry);
    }
  }
  return [...out.values()];
}

const FRESH_STATE: Record<VerificationResult, FeatureVerificationState> = {
  pass: 'passed',
  fail: 'failed',
  unverifiable: 'unverifiable',
};

/**
 * Pure: decide the gate from touched features (with current fingerprints)
 * and recorded evidence (newest first).
 */
export function evaluateVerificationGate(input: {
  touched: Array<{ feature: FeatureEntry; files: ChangedFile[]; fingerprint: string }>;
  evidence: VerificationEvidence[];
  headSha: string | null;
}): VerificationGate {
  const { touched, evidence, headSha } = input;
  if (touched.length === 0) return skippedGate('no_mapped_changes', evidence, headSha);
  const features: FeatureVerification[] = touched.map(({ feature, files, fingerprint }) => {
    const forFeature = evidence.filter((e) => e.featureId === feature.id);
    const latest = forFeature[0] ?? null;
    const fresh = forFeature.find((e) => e.fingerprint === fingerprint) ?? null;
    let state: FeatureVerificationState;
    if (fresh) state = FRESH_STATE[fresh.result];
    else state = latest ? 'stale' : 'missing';
    return {
      featureId: feature.id,
      featureName: feature.name,
      route: feature.route,
      steps: feature.steps,
      proof: feature.proof,
      changedPaths: files.map((f) => f.path),
      fingerprint,
      state,
      latest,
    };
  });
  const failed = features.filter((f) => f.state === 'failed');
  const pending = features.filter((f) => f.state === 'missing' || f.state === 'stale');
  const names = (fs: FeatureVerification[]) => fs.map((f) => f.featureName).join(', ');
  let status: VerificationGateStatus;
  let message: string;
  if (failed.length > 0) {
    status = 'failed';
    message = `Verification failed for ${names(failed)}. Fix the code, re-run the feature steps in the preview and record verify again before committing.`;
  } else if (pending.length > 0) {
    status = 'needs_verification';
    message = `Verify before committing: ${names(pending)} changed and ${pending.length === 1 ? 'has' : 'have'} no current evidence. Start the preview, follow the steps, then record the result with the preview verify op.`;
  } else {
    status = 'passed';
    const passed = features.filter((f) => f.state === 'passed');
    const unverifiable = features.filter((f) => f.state === 'unverifiable');
    const parts: string[] = [];
    if (passed.length > 0) parts.push(`Verified in the preview: ${names(passed)}.`);
    if (unverifiable.length > 0) parts.push(`Not verifiable here: ${names(unverifiable)}.`);
    message = parts.join(' ');
  }
  return { status, skipReason: null, message, headSha, features, evidence };
}

// Session-level gate

export interface VerificationDeps {
  stmts: Pick<
    Stmts,
    | 'getSession'
    | 'getVerificationEvidenceBySession'
    | 'getPushedFinalizeRunForSession'
    | 'listPullRequestsForBranch'
  >;
  findAgent: (agentId: string) => AgentLookup | null;
  /** Test seam; defaults to the process-wide worktree resolver. */
  worktreeIoFor?: (sessionId: string, hostPath: string) => Promise<VerificationWorktreeIo>;
  baseRef?: string;
  /** Test seam; defaults to the desktop app's and the Hub's live preview records. */
  livePreview?: (sessionId: string) => boolean;
  /** Test seam; defaults to reading the linked Hub project's dev server. */
  linkedHubDevServer?: (project: Project) => Promise<boolean>;
}

/**
 * A preview running for the session right now. In the desktop app that is
 * the local preview manager (a dev server it started, or one the user
 * started in the folder); on the Hub it is the desktop-run session's report.
 */
function defaultLivePreview(sessionId: string): boolean {
  const local = getLocalPreviewContext()?.manager.snapshot(sessionId);
  if (local && (local.hasDevServer || local.ports.length > 0)) return true;
  return getDesktopPreviewHub()?.eventFor(sessionId) != null;
}

async function defaultLinkedHubDevServer(project: Project): Promise<boolean> {
  if (!project.remoteLink?.projectId) return false;
  // Lazy: the gateway pulls in the whole Hub client, which this module must not.
  const { linkedHubDevServer } = await import('./preview/linked-hub-dev-server.js');
  return (await linkedHubDevServer(project)) !== null;
}

/**
 * Whether the session can be verified in a preview. A project linked to a
 * Hub keeps its dev server on the Hub, so the desktop app's copy has none,
 * yet its sessions still run a preview locally.
 */
async function previewAvailable(
  deps: VerificationDeps,
  sessionId: string,
  project: Project | null,
): Promise<boolean> {
  if (isDevServerConfigured(project?.prEnv?.devServer)) return true;
  try {
    if ((deps.livePreview ?? defaultLivePreview)(sessionId)) return true;
  } catch {
    // An unreadable preview record falls through to the config checks.
  }
  if (!project) return false;
  try {
    return await (deps.linkedHubDevServer ?? defaultLinkedHubDevServer)(project);
  } catch {
    return false;
  }
}

interface SessionContext {
  session: SessionRow;
  project: Project | null;
  io: VerificationWorktreeIo | null;
}

async function sessionContext(
  deps: VerificationDeps,
  sessionId: string,
): Promise<SessionContext | null> {
  const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!session) return null;
  const project = deps.findAgent(session.agent_id)?.project ?? null;
  const ioFor = deps.worktreeIoFor ?? sessionWorktreeIoFor;
  // A desktop-run session's row keeps no worktree; the runner holds its folder.
  const worktree =
    (session.use_worktree ? session.worktree_path : null) || desktopRunnerWorktreeFor(sessionId);
  const io = worktree ? await ioFor(sessionId, worktree) : null;
  return { session, project, io };
}

/** Null when the session does not exist. */
export async function getSessionVerificationGate(
  deps: VerificationDeps,
  sessionId: string,
): Promise<VerificationGate | null> {
  const ctx = await sessionContext(deps, sessionId);
  if (!ctx) return null;
  const evidence = listVerificationEvidence(deps.stmts, sessionId);
  if (!ctx.io) return skippedGate('no_worktree', evidence);
  const shipped = await shippedHead(deps.stmts, ctx.session, ctx.project, ctx.io);
  if (shipped) return skippedGate('shipped', evidence, shipped);
  if (!(await previewAvailable(deps, sessionId, ctx.project))) {
    return skippedGate('no_preview', evidence);
  }
  return gateForWorktree(ctx.io, evidence, deps.baseRef);
}

/** Commits this session shipped: what Finalize pushed, and merged PR heads of its branch. */
function shippedShas(
  stmts: VerificationDeps['stmts'],
  session: SessionRow,
  project: Project | null,
): Set<string> {
  const shas = new Set<string>();
  const run = stmts.getPushedFinalizeRunForSession.get(session.id) as FinalizeRunRow | undefined;
  if (run?.status === 'pushed') {
    // Ordered fallbacks: head_sha is the trigger-time head, which a Finalize
    // rebase may have replaced, so it counts only on rows that recorded
    // neither of the later ones.
    const sha = run.pushed_head_sha || run.validated_head_sha || run.head_sha;
    if (sha) shas.add(sha);
  }
  const branch = session.worktree_branch;
  if (project && branch) {
    const pulls = stmts.listPullRequestsForBranch.all(
      project.id,
      branch,
      branch,
    ) as PullRequestRow[];
    for (const pr of pulls) {
      if (pr.head_branch === branch && pr.status === 'merged' && pr.head_sha) shas.add(pr.head_sha);
    }
  }
  return shas;
}

/**
 * HEAD, when it is a commit the session already shipped and the worktree has
 * nothing on top of it. A squash merge leaves the session commits outside the
 * base branch, so the merge-base diff keeps listing them; this stops the gate
 * from asking to verify work that already landed. New commits or edits after
 * the push make the gate apply again.
 */
async function shippedHead(
  stmts: VerificationDeps['stmts'],
  session: SessionRow,
  project: Project | null,
  io: VerificationWorktreeIo,
): Promise<string | null> {
  const shas = shippedShas(stmts, session, project);
  if (shas.size === 0) return null;
  const head = await io.git(['rev-parse', 'HEAD']);
  const headSha = head.exitCode === 0 ? head.stdout.trim() : '';
  if (!headSha || !shas.has(headSha)) return null;
  const status = await io.git(['status', '--porcelain', '-z']);
  if (status.exitCode !== 0 || status.stdout.length > 0) return null;
  return headSha;
}

export type TouchedFeature = { feature: FeatureEntry; files: ChangedFile[]; fingerprint: string };

/** The features a worktree's changes touch, with fingerprints; or why the gate skips. */
export async function touchedFeaturesInWorktree(
  io: VerificationWorktreeIo,
  baseRef?: string,
): Promise<
  | { ok: true; touched: TouchedFeature[]; headSha: string | null }
  | { ok: false; reason: VerificationSkipReason; headSha: string | null; detail?: string }
> {
  const probe = await readWorktreeFeatureMap(io);
  if (probe.kind === 'missing') return { ok: false, reason: 'no_feature_map', headSha: null };
  if (probe.kind === 'invalid') {
    return { ok: false, reason: 'feature_map_invalid', headSha: null, detail: probe.message };
  }
  const changes = await collectWorktreeChanges(io, baseRef);
  if (changes.baseError) {
    return {
      ok: false,
      reason: 'base_unresolved',
      headSha: changes.headSha,
      detail: changes.baseError,
    };
  }
  try {
    const touched = await Promise.all(
      featuresTouchedBy(probe.map, changes.files).map(async (t) => ({
        ...t,
        fingerprint: await featureFingerprint(io, t.feature, t.files),
      })),
    );
    return { ok: true, touched, headSha: changes.headSha };
  } catch (err) {
    return {
      ok: false,
      reason: 'base_unresolved',
      headSha: changes.headSha,
      detail: (err as Error).message,
    };
  }
}

/**
 * The gate for a worktree and the session's evidence (newest first). The
 * Hub reads its own session worktree; a desktop-run session's machine reads
 * the linked folder and gets the evidence from the Hub.
 */
export async function gateForWorktree(
  io: VerificationWorktreeIo,
  evidence: VerificationEvidence[],
  baseRef?: string,
): Promise<VerificationGate> {
  const scope = await touchedFeaturesInWorktree(io, baseRef);
  if (!scope.ok) return skippedGate(scope.reason, evidence, scope.headSha, scope.detail);
  return evaluateVerificationGate({ touched: scope.touched, evidence, headSha: scope.headSha });
}

// Recording

export interface RecordVerificationInput {
  sessionId: string;
  /** Feature id, name or alias; resolved against the worktree's map. */
  feature: string;
  result: VerificationResult;
  note?: string | null;
  createdBy?: string | null;
  screenshot?: { body: Buffer; contentType: string } | null;
}

export type RecordVerificationOutcome =
  | { ok: true; evidence: VerificationEvidence; gate: VerificationGate }
  | { ok: false; error: string };

export type RecordVerificationDeps = VerificationDeps &
  SaveSessionArtifactDeps & {
    stmts: VerificationDeps['stmts'] &
      SaveSessionArtifactDeps['stmts'] &
      Pick<Stmts, 'insertVerificationEvidence'>;
    /** Test seam for the artifact write. */
    saveArtifact?: typeof saveSessionArtifact;
  };

function artifactExtension(contentType: string): string {
  if (contentType.includes('png')) return 'png';
  if (contentType.includes('webm')) return 'webm';
  return 'jpg';
}

/** Resolve `feature` against a worktree's map and fingerprint it for new evidence. */
export async function resolveVerificationTarget(
  io: VerificationWorktreeIo,
  feature: string,
  baseRef?: string,
): Promise<
  | { ok: true; feature: FeatureEntry; fingerprint: string; headSha: string | null }
  | { ok: false; error: string }
> {
  const probe = await readWorktreeFeatureMap(io);
  if (probe.kind !== 'ok') {
    return {
      ok: false,
      error:
        probe.kind === 'missing'
          ? `No ${FEATURE_MAP_RELATIVE_PATH} in the worktree, so there is no feature to verify.`
          : `${FEATURE_MAP_RELATIVE_PATH} does not parse: ${probe.message}`,
    };
  }
  const query = feature.trim();
  const match =
    probe.map.features.find((f) => f.id === query.toLowerCase()) ??
    lookupFeature(probe.map, query, 1)[0]?.feature;
  if (!match) {
    return { ok: false, error: `No feature matches "${query}". Use the features list op for ids.` };
  }
  const changes = await collectWorktreeChanges(io, baseRef);
  const owned = featuresTouchedBy(probe.map, changes.files).find((t) => t.feature.id === match.id);
  if (changes.baseError) {
    return { ok: false, error: `Could not list this session's changes: ${changes.baseError}` };
  }
  try {
    const fingerprint = await featureFingerprint(io, match, owned?.files ?? []);
    return { ok: true, feature: match, fingerprint, headSha: changes.headSha };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export interface StoreVerificationInput {
  sessionId: string;
  feature: { id: string; name: string; proof: string[] };
  result: VerificationResult;
  headSha: string | null;
  fingerprint: string;
  note?: string | null;
  createdBy?: string | null;
  screenshot?: { body: Buffer; contentType: string } | null;
}

export const UNVERIFIABLE_NOTE_REQUIRED =
  'An unverifiable result needs a note saying why this preview cannot check the feature.';

/** Save the screenshot artifact and write the evidence row; returns the row id. */
export async function storeVerificationEvidence(
  deps: RecordVerificationDeps,
  input: StoreVerificationInput,
): Promise<string> {
  // Desktop-run sessions store through here directly, so the note rule lives
  // at this boundary and not only in recordVerificationEvidence.
  if (input.result === 'unverifiable' && !input.note?.trim()) {
    throw new Error(UNVERIFIABLE_NOTE_REQUIRED);
  }
  let artifactId: string | null = null;
  if (input.screenshot && input.screenshot.body.length > 0) {
    const save = deps.saveArtifact ?? saveSessionArtifact;
    const view = await save(deps, {
      sessionId: input.sessionId,
      filename: `verify-${input.feature.id}-${input.result}.${artifactExtension(input.screenshot.contentType)}`,
      contentType: input.screenshot.contentType,
      body: input.screenshot.body,
      createdBy: input.createdBy ?? null,
    });
    artifactId = view.id;
  }
  const id = uuidv4();
  const note = input.note?.trim().slice(0, 2000) || null;
  deps.stmts.insertVerificationEvidence.run(
    id,
    input.sessionId,
    artifactId,
    input.feature.id,
    input.feature.name,
    JSON.stringify(input.feature.proof),
    input.result,
    input.headSha,
    input.fingerprint,
    note,
    input.createdBy ?? null,
  );
  return id;
}

export async function recordVerificationEvidence(
  deps: RecordVerificationDeps,
  input: RecordVerificationInput,
): Promise<RecordVerificationOutcome> {
  if (input.result === 'unverifiable' && !input.note?.trim()) {
    return { ok: false, error: UNVERIFIABLE_NOTE_REQUIRED };
  }
  const ctx = await sessionContext(deps, input.sessionId);
  if (!ctx) return { ok: false, error: 'Session not found.' };
  if (!ctx.io) return { ok: false, error: 'This session has no worktree to verify.' };
  const target = await resolveVerificationTarget(ctx.io, input.feature, deps.baseRef);
  if (!target.ok) return target;
  const id = await storeVerificationEvidence(deps, {
    sessionId: input.sessionId,
    feature: target.feature,
    result: input.result,
    headSha: target.headSha,
    fingerprint: target.fingerprint,
    note: input.note,
    createdBy: input.createdBy,
    screenshot: input.screenshot,
  });
  const gate = await getSessionVerificationGate(deps, input.sessionId);
  const evidence = listVerificationEvidence(deps.stmts, input.sessionId).find((e) => e.id === id);
  if (!evidence || !gate)
    return { ok: false, error: 'Evidence was written but could not be read back.' };
  return { ok: true, evidence, gate };
}

// Agent-facing text

export const VERIFY_ACTION_USAGE =
  '`verify` requires `feature` (id, name or alias) and `result`: "pass", "fail", or "unverifiable" with a `note` saying why this preview cannot check the feature.';

/** Validate the preview tool's `verify` operands. */
export function parseVerifyAction(input: {
  feature?: string;
  result?: string;
  note?: string;
}): { ok: true; feature: string; result: VerificationResult } | { ok: false; error: string } {
  const feature = input.feature?.trim() ?? '';
  const result = (input.result ?? '').trim().toLowerCase();
  if (!feature || !(['pass', 'fail', 'unverifiable'] as string[]).includes(result)) {
    return { ok: false, error: VERIFY_ACTION_USAGE };
  }
  if (result === 'unverifiable' && !input.note?.trim()) {
    return { ok: false, error: UNVERIFIABLE_NOTE_REQUIRED };
  }
  return { ok: true, feature, result: result as VerificationResult };
}

/** First line of a recorded `verify` observation. */
export function verifyRecordedHeader(result: VerificationResult, featureName: string): string {
  if (result === 'fail') {
    return `Recorded **fail** for ${featureName}. Fix the code before committing, then re-run the steps and record \`verify\` again.`;
  }
  if (result === 'unverifiable') {
    return `Recorded ${featureName} as **not verifiable** in this preview. It does not block the change; the note tells the reviewer why.`;
  }
  return `Recorded **pass** for ${featureName} (screenshot saved as verification evidence).`;
}

export function formatVerificationGateMarkdown(gate: VerificationGate): string {
  const lines = ['## Verification status', '', `**${gate.status}**: ${gate.message}`];
  for (const f of gate.features) {
    lines.push('', `### ${f.featureName} (\`${f.featureId}\`): ${f.state}`);
    if (f.route) lines.push(`Route: \`${f.route}\``);
    lines.push('Steps:', ...f.steps.map((s, i) => `${i + 1}. ${s}`));
    lines.push('Proof:', ...f.proof.map((p) => `- ${p}`));
    if (f.state === 'stale') lines.push('Files changed since the last recorded check.');
    if (f.latest?.note) lines.push(`Last note: ${f.latest.note}`);
  }
  if (gate.status === 'needs_verification' || gate.status === 'failed') {
    lines.push(
      '',
      'Record each result with `{"tool":"preview","op":"verify","feature":"<id>","result":"pass|fail","note":"what you saw"}` while the preview shows the proof. When this preview cannot reach the feature at all (desktop-only, no data to load it), record `"result":"unverifiable"` with a note saying why instead of fail.',
    );
  }
  return lines.join('\n');
}

// Pull request → session

/**
 * The session whose worktree branch is a PR's head branch, when exactly one
 * session in the project owns it. Hub session branches are
 * `agent-hub/<agentId>/session-<id>`; any other branch has no session.
 */
export function sessionIdForPullRequestBranch(
  deps: {
    stmts: Pick<Stmts, 'getSessionIdsByWorktreeBranch' | 'getSession'>;
    findAgent: (agentId: string) => AgentLookup | null;
  },
  projectId: string,
  headBranch: string,
): string | null {
  if (!headBranch) return null;
  const rows = deps.stmts.getSessionIdsByWorktreeBranch.all(headBranch) as Array<{ id: string }>;
  const inProject = rows.filter((r) => {
    const session = deps.stmts.getSession.get(r.id) as SessionRow | undefined;
    return session ? deps.findAgent(session.agent_id)?.project?.id === projectId : false;
  });
  return inProject.length === 1 ? inProject[0].id : null;
}

/** Points every evidence screenshot URL at `urlFor(artifactId)`. */
export function withArtifactUrls(
  gate: VerificationGate,
  urlFor: (artifactId: string) => string,
): VerificationGate {
  const rewrite = (e: VerificationEvidence): VerificationEvidence => ({
    ...e,
    artifactUrl: e.artifactId ? urlFor(e.artifactId) : null,
  });
  return {
    ...gate,
    evidence: gate.evidence.map(rewrite),
    features: gate.features.map((f) => ({ ...f, latest: f.latest ? rewrite(f.latest) : null })),
  };
}

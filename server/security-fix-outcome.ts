/**
 * What became of a fix that was merged for a security finding.
 *
 * In the code: a scan of the repository reads the newest commit and stores nothing when the
 * branch moved meanwhile, so what it finds after the merge is in the merged code.
 *
 * On the live site there are two questions, each with its own evidence:
 *
 *   - Is the fix live? Only what the deployment stores say when it is decided, by whether
 *     the commit visitors get now contains the merge commit. Never what a scan once saw.
 *   - Is the finding gone? Only a scan of a version that contains the fix can say, and only
 *     when that same scan evaluated the rule of the finding. That the finding is marked as
 *     fixed is not enough: another scan may have done that.
 *
 * | Fix live now       | Scans                                   | Outcome                    |
 * | ------------------ | --------------------------------------- | -------------------------- |
 * | any                | one of a version with the fix finds it  | `still_found`: a failed try |
 * | yes, healthy       | one of a version with the fix does not  | `fixed`                    |
 * | yes, healthy       | none of the fix gave an answer yet      | waiting, scan asked for    |
 * | yes, healthy       | {@link MAX_FIX_SCANS} gave no answer,   | `unverified`               |
 * |                    | or automatic scans are off              |                            |
 * | yes, being checked | any                                     | waiting, a day at most,    |
 * |                    |                                         | then `unverified`          |
 * | yes, unhealthy     | any                                     | `unverified`               |
 * | git cannot tell    | any                                     | waiting, a day at most,    |
 * |                    |                                         | then `unverified`          |
 * | no, within a day   | any                                     | waiting                    |
 * | no, a deploy of it | any                                     | waiting                    |
 * | is under way       |                                         |                            |
 * | no, a deploy waits | any                                     | `approval`: waiting, owner |
 * | for a person       |                                         | told                       |
 * | no, work is held   | any                                     | `held`: waiting, owner told |
 * | no, otherwise      | a recent one finds it                   | `not_live`, with the reason |
 * | no, otherwise      | no recent one gave an answer yet        | waiting, scan asked for    |
 * | no, otherwise      | {@link MAX_FIX_SCANS} recent ones gave  | `unverified`, with the     |
 * |                    | no answer, or automatic scans are off   | reason it is not live      |
 * | no or unknown,     | a recent one does not find it           | `fixed`: nothing is left   |
 * | after a day        |                                         | to repair                  |
 *
 * "A day" is {@link FIX_LIVE_WAIT_MS} after the merge, and a recent scan is one after that.
 * The waiting rows, `unverified`, `approval` and `held` leave the card closed, use up no
 * try, and are decided again at every look.
 */
import { getDb } from './db.js';
import { getHealthCheck } from './deploy/deploy-health-store.js';
import { getDeployment } from './deploy/deployment-store.js';
import { plainIsAncestor } from './finalize/git-ancestry.js';
import { isFullSha } from './native-pr/git-read.js';
import { bareRepoPath } from './native-pr/host.js';
import { parseNativePrUrl } from './native-pr/url.js';
import { PRODUCTION_ENVIRONMENT } from './preview/production-environment.js';
import { getQueuedDeploy } from './preview/production-release-store.js';
import type { ScanNotEvaluated } from './security-audit/scan-types.js';
import type { ScanEvidence, ScannedVersion } from './security-evidence-store.js';
import type { FindingWork } from './security-findings.js';
import { liveVersion, sqlMs, versionOf, type LiveVersion } from './security-live-version.js';
import type { DeploymentRow, KanbanCardRow } from './types.js';
import type { SecurityFixScan } from '../shared/utils/securityScanner.js';

export const FIX_LIVE_WAIT_MS = 24 * 60 * 60_000;
/** Scans of a live fix that gave no answer before the owner is told. */
export const MAX_FIX_SCANS = 3;
export const FIX_SCAN_RETRY_MS = 60 * 60_000;
const SECOND = 1000;
/** Rows looked at. The newest decide. */
const SHOWN = 50;

export interface FixMerge {
  at: number;
  /** The commit on the default branch, when it is known. */
  sha: string | null;
}

/** How a merged fix stands that nothing is decided about. All but `waiting` are told. */
export type FixStanding = 'waiting' | 'approval' | 'held' | 'unverified';

/** `note`: what is known, in full sentences. `live`: whether the fix is, null if unknown. */
export type FixOutcome =
  | { kind: 'fixed' }
  | { kind: 'still_found' | 'not_live'; note: string }
  | { kind: FixStanding; note: string; scan: boolean; live: boolean | null };

export const STILL_FOUND_NOTE = 'A scan after the merge still finds this.';

/** What was merged for the finding since it opened, or when its card was done. */
export function mergeOfFinding(
  row: Pick<FindingWork, 'project_id' | 'opened_at'>,
  card: KanbanCardRow,
): FixMerge | null {
  const pr = parseNativePrUrl(card.pr_url);
  if (pr?.projectId === row.project_id) {
    const merged = getDb()
      .prepare(
        `SELECT merged_at AS at, merged_sha AS sha FROM pull_requests
          WHERE project_id = ? AND number = ? AND status = 'merged' AND merged_at > ?`,
      )
      .get(row.project_id, pr.number, row.opened_at) as FixMerge | undefined;
    if (merged) return merged;
  }
  const done = (card as { completed_at?: string | null }).completed_at;
  return done ? { at: sqlMs(done), sha: null } : null;
}

/** Whether a scan of the repository after the merge found it all the same. */
export const foundInMergedCode = (
  row: Pick<FindingWork, 'last_seen_at'>,
  mergedAt: number,
): boolean => row.last_seen_at > mergedAt + SECOND;

// The facts about a fix of the live site

/** What the caller knows. Asked again after every wait, so nothing in it is old. */
export interface FixQuestion {
  projectId: string;
  findingId: string;
  lastSeenAt: number;
  merge: FixMerge;
  /** Why the project starts no automatic work now, in a full sentence. */
  hold: string | null;
  /** Whether Agent Hub may scan the live site by itself. */
  canScan: boolean;
  now: number;
}

interface SiteScan {
  startedAt: number;
  at: number;
  /** What it said about the finding, whatever later scans said. */
  result: SecurityFixScan['result'];
  /** It began after the last sighting. Only then can it say that the finding is gone. */
  sinceLastSeen: boolean;
  /** Null when it cannot be said which version it looked at. */
  version: ScannedVersion | null;
}

interface Facts extends FixQuestion {
  /** Marked as fixed, by a scan of any version. */
  gone: boolean;
  live: LiveVersion | null;
  /** Newest first, as the deployments are. */
  scans: SiteScan[];
  deployments: Array<{ row: DeploymentRow; version: ScannedVersion }>;
  queued: ScannedVersion | null;
}

/** For a scan that did not keep what it looked at. */
function versionThen(projectId: string, scan: ScanEvidence): ScannedVersion | null {
  const deployment = scan.deploymentId
    ? getDeployment(scan.deploymentId)
    : (getDb()
        .prepare(
          `SELECT * FROM deployments
            WHERE project_id = ? AND environment = ? AND status = 'success'
              AND CAST(strftime('%s', completed_at) AS INTEGER) * 1000 + 1000 <= ?
            ORDER BY datetime(completed_at) DESC, rowid DESC LIMIT 1`,
        )
        .get(projectId, PRODUCTION_ENVIRONMENT, scan.startedAt) as DeploymentRow | undefined);
  return deployment ? versionOf(deployment) : null;
}

type OfFinding = Pick<FixQuestion, 'projectId' | 'findingId' | 'lastSeenAt'>;

/** What the finding's scanner says in a scan that did not report it. */
function answerOfScan(
  question: OfFinding,
  from: number,
  to: number,
): 'not_found' | 'rule_skipped' | 'failed' {
  const runs = getDb()
    .prepare(
      `SELECT r.status, r.not_evaluated AS skipped, f.rule_id AS rule
         FROM security_scan_findings f
         JOIN security_scan_runs r ON r.project_id = f.project_id AND r.scanner = f.scanner
        WHERE f.project_id = ? AND f.id = ? AND r.started_at >= ? AND r.finished_at <= ?`,
    )
    .all(question.projectId, question.findingId, from, to) as Array<{
    status: string;
    skipped: string | null;
    rule: string;
  }>;
  const skips = (skipped: string | null, rule: string): boolean =>
    (JSON.parse(skipped ?? '[]') as ScanNotEvaluated[]).some((n) => n.ruleId === rule);
  const ended = runs.filter((r) => r.status === 'succeeded');
  if (ended.length === 0) return 'failed';
  return ended.some((r) => !skips(r.skipped, r.rule)) ? 'not_found' : 'rule_skipped';
}

function scansSince(question: OfFinding, from: number): SiteScan[] {
  const { projectId, lastSeenAt } = question;
  const rows = getDb()
    .prepare(
      `SELECT at, data FROM evidence_events
        WHERE project_id = ? AND kind = 'scan' AND at >= ? ORDER BY at DESC, rowid DESC LIMIT ?`,
    )
    .all(projectId, from, SHOWN) as Array<{ at: number; data: string }>;
  return rows.flatMap(({ at, data }) => {
    const scan = JSON.parse(data) as ScanEvidence;
    const runs = scan.runs.filter((r) => r.category === 'live_site');
    if (runs.length === 0) return [];
    const { startedAt } = scan;
    const sinceLastSeen = startedAt > lastSeenAt;
    const found = scan.found?.includes(question.findingId) || (!sinceLastSeen && lastSeenAt <= at);
    const answer = found ? 'found' : answerOfScan(question, startedAt, at);
    // An older row does not say what it saw, unless it saw nothing at all.
    const kept = sinceLastSeen || scan.found || runs.every((r) => r.findings === 0);
    return [
      {
        ...{ startedAt, at, sinceLastSeen },
        result: answer === 'not_found' && !kept ? 'unknown' : answer,
        version: scan.live !== undefined ? scan.live : versionThen(projectId, scan),
      },
    ];
  });
}

function readFacts(question: FixQuestion): Facts {
  const { projectId, findingId, merge } = question;
  const status = getDb()
    .prepare('SELECT status FROM security_scan_findings WHERE project_id = ? AND id = ?')
    .pluck()
    .get(projectId, findingId);
  const deployments = getDb()
    .prepare(
      `SELECT * FROM deployments WHERE project_id = ? AND environment = ? AND created_at >= ?
        ORDER BY rowid DESC LIMIT ?`,
    )
    .all(
      ...[projectId, PRODUCTION_ENVIRONMENT],
      new Date(merge.at - SECOND).toISOString().slice(0, 19).replace('T', ' '),
      SHOWN,
    ) as DeploymentRow[];
  const queued = getQueuedDeploy(projectId);
  return {
    ...question,
    gone: status === 'fixed',
    live: liveVersion(projectId),
    scans: scansSince(question, merge.at),
    deployments: deployments.map((row) => ({ row, version: versionOf(row) })),
    queued: queued && { deploymentId: null, ref: queued.commitSha, chosenAt: merge.at },
  };
}

// Whether a version contains the fix

/** Answers of git about two commits, which never change. */
const ancestry = new Map<string, boolean>();

const fixCommit = (merge: FixMerge): string | null =>
  merge.sha && isFullSha(merge.sha) ? merge.sha : null;

/**
 * What can be said without asking git: what it answered before. Else a version chosen before
 * the merge cannot contain it, and one chosen after it does when nobody knows which commit
 * was merged. Else null: unknown.
 */
function containsAsKnown(merge: FixMerge, version: ScannedVersion): boolean | null {
  const sha = fixCommit(merge);
  const answer = sha ? ancestry.get(`${sha}:${version.ref}`) : undefined;
  if (answer !== undefined) return answer;
  // Deployments are stored in whole seconds.
  if (version.chosenAt < merge.at - SECOND) return false;
  return sha ? null : true;
}

/** Git decides, where it can. */
async function containsFix(
  projectId: string,
  merge: FixMerge,
  version: ScannedVersion,
): Promise<boolean | null> {
  const sha = fixCommit(merge);
  if (sha && isFullSha(version.ref) && !ancestry.has(`${sha}:${version.ref}`)) {
    const answer = await plainIsAncestor(bareRepoPath(projectId), sha, version.ref);
    if (answer !== null) {
      if (ancestry.size >= 5000) ancestry.clear();
      ancestry.set(`${sha}:${version.ref}`, answer);
    }
  }
  return containsAsKnown(merge, version);
}

/** What the scans since the merge of a fix saw, for a person. The newest first. */
export const scansOfFix = (
  question: OfFinding,
  merge: FixMerge,
  limit: number,
  until = Infinity,
): SecurityFixScan[] =>
  scansSince(question, merge.at)
    .filter((scan) => scan.startedAt <= until)
    .slice(0, limit)
    .map(({ at, result, version }) => ({
      ...{ at, result, commit: version?.ref ?? null },
      deploymentId: version?.deploymentId ?? null,
      hasFix: version && containsAsKnown(merge, version),
    }));

type Contains = (version: ScannedVersion | null) => boolean | null;

// The decision

const MERGED = 'A fix was merged';
/** Why the newest deployment with the fix is not what visitors get. */
function whyNotLive(row: DeploymentRow | undefined): string {
  switch (row?.status) {
    case undefined:
      return 'It was not deployed after the merge.';
    case 'error':
      return 'Its deploy failed.';
    case 'cancelled':
      return 'Its deploy was cancelled or not allowed.';
    default:
      return getHealthCheck(row!.id)?.state === 'unhealthy'
        ? 'It was live, failed its health check and was switched back.'
        : 'It was live until an earlier version was deployed again.';
  }
}

/** The table above. Everything it needs is in `facts`, read just before. */
function decide(facts: Facts, contains: Contains): FixOutcome {
  const { now, merge, lastSeenAt, gone, live, scans, canScan } = facts;
  const overdue = now - merge.at >= FIX_LIVE_WAIT_MS;
  const fixIsLive = live ? contains(live) : false;
  const waiting = (note: string, scan = false): FixOutcome => ({
    ...{ kind: 'waiting', note, scan, live: fixIsLive },
  });
  const unverified = (because: string, scan = false): FixOutcome => ({
    ...{ kind: 'unverified', scan, live: fixIsLive },
    note: `${MERGED}, but it could not be verified: ${because.replace(/\.$/, '')}. It counts neither as repaired nor as open work until a scan can tell.`,
  });
  /** Whether to scan for an answer now, or null when that was tried often enough. */
  const askScan = (without: SiteScan[]): boolean | null => {
    if (!canScan || without.length >= MAX_FIX_SCANS) return null;
    return without.length === 0 || now - without[0]!.at >= FIX_SCAN_RETRY_MS;
  };

  const sawIt = scans.find((s) => s.startedAt <= lastSeenAt && lastSeenAt <= s.at);
  const missedIt = (s: SiteScan): boolean => s.sinceLastSeen && s.result === 'not_found';
  if (!gone && sawIt && contains(sawIt.version)) {
    return { kind: 'still_found', note: STILL_FOUND_NOTE };
  }

  if (fixIsLive) {
    const overdueCheck = now - live!.since >= FIX_LIVE_WAIT_MS;
    if (live!.health === 'failed') {
      return unverified('it is live, and the version that has it failed its health check');
    }
    if (live!.health === 'checking') {
      return overdueCheck
        ? unverified('it is live, and the health check of its deploy did not end')
        : waiting(
            `${MERGED} and deployed. Once that proved healthy, a scan shows whether it worked.`,
          );
    }
    const ofFix = scans.filter((s) => contains(s.version));
    if (gone && ofFix.some(missedIt)) return { kind: 'fixed' };
    const scan = askScan(ofFix);
    if (scan !== null) {
      return waiting(
        `${MERGED} and is live, but no scan has confirmed yet that it worked. The next scan shows that.`,
        scan,
      );
    }
    return unverified(
      canScan
        ? `it is live, and ${ofFix.length} scans of the live site since then gave no answer`
        : 'it is live, and automatic scans of the live site are off',
    );
  }

  const soon = `${MERGED}. Once it is deployed, the next scan shows whether it worked.`;
  const recent = merge.at + FIX_LIVE_WAIT_MS;
  const recentScans = scans.filter((s) => s.startedAt >= recent);
  if (gone && recentScans.some(missedIt)) return { kind: 'fixed' };
  const seenRecently = !gone && lastSeenAt >= recent;
  const scan = seenRecently ? null : askScan(recentScans);
  if (fixIsLive === null) {
    return overdue
      ? unverified('git cannot tell whether the live version has it', scan === true)
      : waiting(soon);
  }
  const ofFix = facts.deployments.find((d) => contains(d.version))?.row;
  const queued = !!facts.queued && contains(facts.queued) === true;
  const tell = (kind: 'approval' | 'held', note: string): FixOutcome => ({
    ...{ kind: overdue ? kind : 'waiting', note, scan: false, live: fixIsLive },
  });
  if (ofFix?.status === 'awaiting_approval') {
    return tell('approval', `${MERGED}. Its deploy waits for a person to allow it.`);
  }
  if (facts.hold && (queued || !ofFix)) {
    return tell('held', `${MERGED}, and was not deployed yet. ${facts.hold}`);
  }
  if (queued || ofFix?.status === 'pending' || ofFix?.status === 'running' || !overdue) {
    return waiting(soon);
  }
  if (scan !== null) return waiting(soon, scan);
  const unclear = !ofFix && facts.deployments.some((d) => contains(d.version) === null);
  const why = unclear ? 'Git cannot tell whether a deploy since then had it.' : whyNotLive(ofFix);
  if (!seenRecently) {
    const noAnswer = canScan
      ? `${recentScans.length} scans of the live site gave no answer`
      : 'automatic scans of the live site are off';
    return unverified(`${noAnswer}, so nobody knows whether the problem is still there. ${why}`);
  }
  return {
    kind: 'not_live',
    note: `${MERGED}, but the live site still runs a version without it, and a scan still finds this. ${why}`,
  };
}

/**
 * What became of the fix of a live site finding. `ask` is called again after every wait for
 * git, and the decision uses only what it and the stores say then. Null when it has nothing
 * to ask any more, or when deployments come faster than git answers.
 */
export async function fixOutcome(ask: () => FixQuestion | null): Promise<FixOutcome | null> {
  const known = new Map<string, boolean | null>();
  for (let round = 0; round < 5; round++) {
    const question = ask();
    if (!question) return null;
    const facts = readFacts(question);
    const { merge, projectId } = facts;
    const key = (v: ScannedVersion) => JSON.stringify([merge.sha, merge.at, v.ref, v.chosenAt]);
    const open = [
      facts.live,
      facts.queued,
      ...facts.scans.map((s) => s.version),
      ...facts.deployments.map((d) => d.version),
    ].filter((v): v is ScannedVersion => v !== null && !known.has(key(v)));
    if (open.length === 0) return decide(facts, (v) => (v ? (known.get(key(v)) ?? null) : null));
    for (const version of open) {
      if (!known.has(key(version))) {
        known.set(key(version), await containsFix(projectId, merge, version));
      }
    }
  }
  return null;
}

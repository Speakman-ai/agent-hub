/**
 * The evidence log of a project created with the self-running option: what was scanned,
 * changed, deployed and approved, how it went and who did it. It records what happened
 * and claims nothing about any standard.
 *
 * Where an entry comes from, and why it is still there at the end of the retention period:
 *
 *   change     `pull_requests`, `pull_request_reviews`, `finalize_runs`,
 *              `finalize_review_rounds` and `finalize_run_steps`. Nothing deletes them, not
 *              even deleting the session, and a merged pull request does not change.
 *   deploy     `deployments` and `deployment_health_checks`: a row per deploy, final once
 *              it ended.
 *   approval   `approval_requests` (orgs.db): a row per request, final once answered. A
 *              deploy approved on the Deployments page has one in `deployment_approvals`.
 *   scan, finding, autonomy
 *              `evidence_events`. The scan tables do not say which runs were one scan and
 *              a finding only has its newest state, and so has `Project.autonomy`.
 *
 * Entries older than the retention period are not shown. Nothing here writes.
 */
import { listAnsweredApprovals, type ApprovalRequest } from './approvals-store.js';
import { cleanText } from './clean-text.js';
import { getDb } from './db.js';
import { DEPLOYMENT_WAITING_TYPE } from './deploy/deploy-orchestrator.js';
import { deploymentHealth } from './deploy/deploy-health-store.js';
import { listDeploymentsForReport } from './deploy/deployment-store.js';
import { approvalTitle } from './operations-report-sections/approvals.js';
import { buildNativePrUrl } from './native-pr/url.js';
import { productionReleaseWire } from './preview/production-release-store.js';
import {
  evidenceSettings,
  evidenceStart,
  listEvidenceEvents,
  type FindingEvidence,
  type ScanEvidence,
  type StoredEvidence,
} from './security-evidence-store.js';
import type { DeploymentRow, Project } from './types.js';
import { getUserById } from './users-store.js';
import { AUTO_ROLLBACK_TRIGGER } from '../shared/utils/deployHealth.js';
import { parseFinalizeQaOutcome } from '../shared/utils/finalizeQa.js';
import { countText, durationText, viewRoute } from '../shared/utils/operationsReport.js';
import {
  productionDeployOutcome,
  productionDeployRange,
} from '../shared/utils/productionDeploy.js';
import type {
  EvidenceEntry,
  EvidenceLogWire,
  EvidencePerson,
} from '../shared/utils/securityEvidence.js';
import { tabLabel, type SecurityCategory } from '../shared/utils/securityScanner.js';

const HUB = 'Agent Hub';

type Entry = Omit<EvidenceEntry, 'at'> & { at: number };

/** Somebody of this Hub. Actors are stored by id, and as a name by older code. */
function person(role: string, actor: string | null | undefined): EvidencePerson {
  const user = actor ? getUserById(actor) : null;
  if (user) return { role, userId: user.id, name: user.username };
  return { role, userId: null, name: actor?.trim() ? cleanText(actor) : HUB };
}

const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

// Scans and findings

const SCAN_STARTS: Record<string, string> = {
  manual: 'Started by a person',
  schedule: 'Scheduled',
  deploy: 'After a production deploy',
  push: 'After a push to the default branch',
};

function scanEntry({ id, at }: { id: string; at: number }, data: ScanEvidence): Entry {
  const failed = data.runs.filter((r) => r.status === 'failed').length;
  const total = (key: 'findings' | 'new' | 'reopened' | 'fixed') =>
    data.runs.reduce((sum, run) => sum + run[key], 0);
  return {
    ...{ id, at, kind: 'scan', title: 'Security scan', controls: [] },
    result: `${countText(total('findings'), 'finding')}, ${total('new') + total('reopened')} new, ${total('fixed')} fixed${failed > 0 ? `, ${countText(failed, 'scanner')} failed` : ''}`,
    people: [],
    details: [
      `${SCAN_STARTS[data.trigger] ?? upperFirst(data.trigger)}.`,
      ...data.runs.map((run) => {
        const name = `${tabLabel(run.category as SecurityCategory)} (${run.scanner})`;
        if (run.status === 'succeeded') return `${name}: ${countText(run.findings, 'finding')}`;
        return `${name}: ${run.status === 'failed' ? 'failed' : 'could not run here'}`;
      }),
    ],
    reference: data.commit ?? data.deploymentId,
    route: null,
  };
}

const FINDING_RESULTS: Record<FindingEvidence['change'], string> = {
  opened: 'Found',
  reopened: 'Found again',
  fixed: 'Fixed',
  dismissed: 'Dismissed',
};

function storedEntry(project: Project, event: StoredEvidence): Entry {
  const { id, at } = event;
  const security = `#/security/${encodeURIComponent(project.id)}`;
  switch (event.kind) {
    case 'scan':
      return { ...scanEntry(event, event.data), route: security };
    case 'finding': {
      const { change, title, severity, category, controls, by } = event.data;
      return {
        ...{ id, at, kind: 'finding', title, result: FINDING_RESULTS[change] },
        people: change === 'dismissed' ? [person('Dismissed by', by)] : [],
        details: [`${upperFirst(severity)}, ${tabLabel(category as SecurityCategory)}.`],
        ...{ controls, reference: null, route: security },
      };
    }
    case 'autonomy':
      return {
        ...{ id, at, kind: 'autonomy', title: 'Self-running settings changed' },
        result: event.data.changes.join('; '),
        people: [person('Changed by', event.data.by)],
        ...{ details: [], controls: [], reference: null },
        route: viewRoute(`project-settings:${project.id}:autonomy`),
      };
  }
}

// Changes

interface MergedRow {
  id: string;
  number: number;
  title: string;
  author: string;
  head_branch: string;
  head_sha: string;
  merged_sha: string | null;
  merged_by: string | null;
  merged_at: number;
}

interface RunOfChange {
  id: string;
  reviewer_verdict: string | null;
  qa_outcome: string | null;
}

const QA_RESULTS: Record<string, string> = {
  passed: 'passed',
  failed: 'failed',
  skipped: 'did not run',
  nothing_to_test: 'had nothing to test',
};

function changeEntry(project: Project, pr: MergedRow): Entry {
  const db = getDb();
  // The run that tested what was merged. A pull request can have had several.
  const run = db
    .prepare(
      `SELECT id, reviewer_verdict, qa_outcome FROM finalize_runs
        WHERE project_id = @project AND started_at <= @mergedAt
          AND (pr_url = @url OR (branch = @branch AND head_sha = @head))
        ORDER BY (head_sha = @head) DESC, started_at DESC LIMIT 1`,
    )
    .get({
      ...{ project: project.id, url: buildNativePrUrl(project.id, pr.number) },
      ...{ branch: pr.head_branch, head: pr.head_sha, mergedAt: pr.merged_at },
    }) as RunOfChange | undefined;
  const reviews = db
    .prepare(
      `SELECT reviewer, state FROM pull_request_reviews
        WHERE project_id = ? AND pr_number = ? AND state != 'commented' AND created_at <= ?
        ORDER BY created_at, rowid`,
    )
    .all(project.id, pr.number, pr.merged_at) as Array<{ reviewer: string; state: string }>;
  const latest = new Map(reviews.map((r) => [r.reviewer, r.state]));
  const details: string[] = [];
  if (run) {
    const rounds = db
      .prepare('SELECT COUNT(*) FROM finalize_review_rounds WHERE run_id = ?')
      .pluck()
      .get(run.id) as number;
    const verdict = run.reviewer_verdict?.replace(/_/g, ' ');
    details.push(
      verdict
        ? `Review by the reviewer agent: ${verdict}${rounds > 1 ? ` after ${rounds} rounds` : ''}`
        : 'Review by the reviewer agent: none recorded',
    );
    const steps = db
      .prepare(
        'SELECT state, COUNT(*) AS n FROM finalize_run_steps WHERE run_id = ? GROUP BY state',
      )
      .all(run.id) as Array<{ state: string; n: number }>;
    const of = (state: string) => steps.find((s) => s.state === state)?.n ?? 0;
    details.push(
      steps.length === 0
        ? 'Tests: none recorded'
        : `Tests: ${countText(of('passed'), 'check')} passed${of('failed') > 0 ? `, ${of('failed')} failed` : ''}${of('skipped') > 0 ? `, ${of('skipped')} skipped` : ''}`,
    );
    const qa = parseFinalizeQaOutcome(run.qa_outcome);
    const cases = qa?.cases?.length ?? 0;
    details.push(
      qa
        ? `QA: ${QA_RESULTS[qa.status] ?? qa.status.replace(/_/g, ' ')}${cases > 0 ? ` (${countText(cases, 'case')})` : ''}`
        : 'QA: did not run',
    );
  } else {
    details.push('Review, tests and QA: no Finalize run is recorded for it');
  }
  return {
    ...{ id: `change:${pr.id}`, at: pr.merged_at, kind: 'change' },
    ...{ title: `#${pr.number} ${cleanText(pr.title)}`, result: 'Merged' },
    people: [
      person('Opened by', pr.author),
      ...[...latest].flatMap(([reviewer, state]) =>
        state === 'approved' ? [person('Approved by', reviewer)] : [],
      ),
      person('Merged by', pr.merged_by),
    ],
    ...{ details, controls: [], reference: pr.merged_sha ?? pr.head_sha },
    route: `#/pulls/${encodeURIComponent(project.id)}?pr=${pr.number}`,
  };
}

const changes = (project: Project, from: number, to: number): Entry[] =>
  (
    getDb()
      .prepare(
        `SELECT id, number, title, author, head_branch, head_sha, merged_sha, merged_by, merged_at
           FROM pull_requests
          WHERE project_id = ? AND status = 'merged' AND merged_at >= ? AND merged_at < ?`,
      )
      .all(project.id, from, to) as MergedRow[]
  ).map((pr) => changeEntry(project, pr));

// Deploys

const sqlMs = (sql: string): number => Date.parse(`${sql.slice(0, 19).replace(' ', 'T')}Z`);

const DEPLOY_STARTS: Record<string, string> = {
  push: 'a push',
  merge: 'a merge',
  launch: 'the launch',
  schedule: 'a schedule',
  release_gate: 'a release gate',
};

function deployEntry(project: Project, row: DeploymentRow): Entry {
  const health = deploymentHealth(row.id);
  const release = productionReleaseWire(row.id);
  const deployment = { ...row, health, release };
  const automatic = row.trigger === AUTO_ROLLBACK_TRIGGER;
  const rollback = automatic || row.trigger === 'rollback' || release?.kind === 'switch_back';
  const by = row.triggered_by ? [person('Started for', row.triggered_by)] : [];
  return {
    ...{ id: `deploy:${row.id}`, at: sqlMs(row.completed_at!), kind: 'deploy', controls: [] },
    title: `${rollback ? 'Rollback' : 'Deploy'} of ${row.environment}: ${productionDeployRange(deployment)}`,
    result: upperFirst(productionDeployOutcome(deployment).label),
    people: automatic ? [person('Started by', null)] : by,
    details: [
      ...(automatic ? ['The version before it failed its health check.'] : []),
      ...(!automatic && DEPLOY_STARTS[row.trigger]
        ? [`Started by ${DEPLOY_STARTS[row.trigger]}.`]
        : []),
    ],
    reference: row.id,
    route: `#/deployments/${encodeURIComponent(project.id)}`,
  };
}

// Approvals

function approvalEntry(approval: ApprovalRequest): Entry {
  const { resolution, requestedAt, resolvedAt, resolvedBy } = approval;
  const waited = `Asked ${durationText(resolvedAt! - requestedAt)} before.`;
  const answered = resolution === 'timeout' || resolution === 'aborted' ? null : resolvedBy;
  const result = {
    allowed: 'Allowed',
    denied: resolution === 'timeout' ? 'Denied, because nobody answered' : 'Denied',
    cancelled: 'Withdrawn before an answer',
    pending: 'Waiting',
  }[approval.status];
  return {
    ...{ id: `approval:${approval.id}`, at: resolvedAt!, kind: 'approval', result },
    title: cleanText(approvalTitle(approval)),
    people: [
      ...(approval.userId ? [person('Asked', approval.userId)] : []),
      ...(answered ? [person('Answered by', answered)] : []),
    ],
    details: [waited],
    ...{ controls: [], reference: approval.id, route: null },
  };
}

function deploymentApprovals(project: Project, from: number, to: number): Entry[] {
  const rows = getDb()
    .prepare(
      `SELECT a.id, a.approver_user_id, a.decision, a.created_at, d.id AS deployment_id,
              d.environment
         FROM deployment_approvals a JOIN deployments d ON d.id = a.deployment_id
        WHERE d.project_id = ? AND a.created_at >= ? AND a.created_at < ?`,
    )
    .all(project.id, sqlTime(from), sqlTime(to)) as Array<{
    id: string;
    approver_user_id: string;
    decision: string;
    created_at: string;
    deployment_id: string;
    environment: string;
  }>;
  return rows.map((row) => ({
    ...{ id: `deployment-approval:${row.id}`, at: sqlMs(row.created_at), kind: 'approval' },
    title: `Deploy ${row.environment}`,
    result: row.decision === 'approved' ? 'Allowed' : 'Denied',
    people: [person('Answered by', row.approver_user_id)],
    ...{ details: [], controls: [], reference: row.deployment_id },
    route: `#/deployments/${encodeURIComponent(project.id)}`,
  }));
}

const sqlTime = (at: number): string => new Date(at).toISOString().slice(0, 19).replace('T', ' ');

function approvals(project: Project, orgId: string, from: number, to: number): Entry[] {
  const asked = listAnsweredApprovals(orgId, project.id, from, to);
  // The same answer, when the deploy had asked a person through a request as well.
  const counted = new Set(
    asked.flatMap((a) => (a.waiting?.type === DEPLOYMENT_WAITING_TYPE ? [a.waiting.ref] : [])),
  );
  return [
    ...asked.map(approvalEntry),
    ...deploymentApprovals(project, from, to).filter((e) => !counted.has(e.reference!)),
  ];
}

/** What happened in [from, to), oldest first. `from` and `to` are midnights in UTC. */
export function readEvidenceLog(
  project: Project,
  orgId: string,
  period: { from: number; to: number },
  now = Date.now(),
): EvidenceLogWire {
  const { retentionDays } = evidenceSettings(project.id);
  const from = Math.max(period.from, evidenceStart(project.id, now));
  const { to } = period;
  const entries =
    from >= to
      ? []
      : [
          ...listEvidenceEvents(project.id, from, to).map((e) => storedEntry(project, e)),
          ...changes(project, from, to),
          ...listDeploymentsForReport(project.id, from, to).ended.map((d) =>
            deployEntry(project, d),
          ),
          ...approvals(project, orgId, from, to),
        ];
  return {
    ...{ projectId: project.id, projectName: project.name, retentionDays },
    periodStart: new Date(period.from).toISOString(),
    periodEnd: new Date(to).toISOString(),
    entries: entries
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
      .map((entry) => ({ ...entry, at: new Date(entry.at).toISOString() })),
  };
}

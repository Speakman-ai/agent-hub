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
 *              `security-evidence-changes.ts` says which run checked what was merged.
 *   deploy     `deployments` and `deployment_health_checks`: a row per deploy, final once
 *              it ended.
 *   approval   `approval_requests` (orgs.db): a row per request, final once answered. A
 *              deploy approved on the Deployments page has one in `deployment_approvals`.
 *   price      `billing_plan_changes` (orgs.db): a row per change of a plan, final once applied.
 *              Only deleting the project deletes them.
 *   scan, finding, autonomy
 *              `evidence_events`. The scan tables do not say which runs were one scan and
 *              a finding only has its newest state, and so has `Project.autonomy`.
 *
 * Entries older than the retention period are not shown. Nothing here writes.
 */
import { listAnsweredApprovals, type ApprovalRequest } from './approvals-store.js';
import { PREVIOUS_ACCOUNT_NOTE } from '../shared/utils/billingPlans.js';
import { changeText, isOfPreviousAccount } from './billing/plan-catalog.js';
import { listAppliedPlanChanges, type PlanChange } from './billing/plan-catalog-store.js';
import { cleanText } from './clean-text.js';
import { getDb } from './db.js';
import { DEPLOYMENT_WAITING_TYPE } from './deploy/deploy-orchestrator.js';
import { deploymentHealth } from './deploy/deploy-health-store.js';
import { listDeploymentsForReport } from './deploy/deployment-store.js';
import { approvalTitle } from './operations-report-sections/approvals.js';
import { productionReleaseWire } from './preview/production-release-store.js';
import { mergedChangeEvidence } from './security-evidence-changes.js';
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
import { countText, durationText, viewRoute } from '../shared/utils/operationsReport.js';
import {
  productionDeployOutcome,
  productionDeployRange,
} from '../shared/utils/productionDeploy.js';
import {
  UNCHECKED_CHANGE_RESULT,
  type EvidenceEntry,
  type EvidenceLogWire,
  type EvidencePerson,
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
    result: `${countText(total('findings'), 'finding')}, ${total('new') + total('reopened')} new, ${total('fixed')} no longer found${failed > 0 ? `, ${countText(failed, 'scanner')} failed` : ''}`,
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

const changes = (project: Project, from: number, to: number): Entry[] =>
  mergedChangeEvidence(project.id, from, to).map((change) => ({
    ...{ id: `change:${change.id}`, at: change.mergedAt, kind: 'change' },
    title: `#${change.number} ${change.title}`,
    result: change.checked ? 'Merged' : UNCHECKED_CHANGE_RESULT,
    people: [
      person('Opened by', change.author),
      ...change.reviews.flatMap(({ reviewer, state }) =>
        state === 'approved' ? [person('Approved by', reviewer)] : [],
      ),
      person('Merged by', change.mergedBy),
    ],
    ...{ details: change.details, controls: [], reference: change.reference },
    route: `#/pulls/${encodeURIComponent(project.id)}?pr=${change.number}`,
  }));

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

// Plans and prices

const BY_KIND: Record<PlanChange['byKind'], string> = {
  person: 'a person',
  product_owner: 'the product owner agent',
  agent: 'an agent or a script',
};

function priceEntry(project: Project, c: PlanChange): Entry {
  const byPerson = c.byKind === 'person';
  return {
    ...{ id: `price:${c.id}`, at: c.endedAt!, kind: 'price', result: 'Applied' },
    title: cleanText(changeText(c)),
    people: [
      person(byPerson ? 'Changed by' : 'Proposed by', byPerson ? (c.byUser ?? c.byName) : c.byName),
      ...(c.allowedBy ? [person('Approved by', c.allowedBy)] : []),
    ],
    details: [
      `Made by ${BY_KIND[c.byKind]}${byPerson ? '' : c.allowedBy ? ', and a person approved it' : ', inside the limits of the owner'}.`,
      ...(c.kind === 'price' ? ['For new subscribers only.'] : []),
      ...(c.reason ? [`Reason: ${cleanText(c.reason)}`] : []),
      ...(c.accountId ? [`Stripe account: ${c.accountId}.`] : []),
      ...(isOfPreviousAccount(c) ? [PREVIOUS_ACCOUNT_NOTE] : []),
    ],
    ...{ controls: [], reference: c.id },
    route: viewRoute(`project-settings:${project.id}:billing`),
  };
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
          ...listAppliedPlanChanges({ orgId, projectId: project.id }, from, to).map((c) =>
            priceEntry(project, c),
          ),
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

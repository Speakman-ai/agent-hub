/**
 * What the Security page, the evidence log and the security part of the operations
 * report show, on projects of their own:
 *
 *   - `critical`: self-running with a running epic. Its next scan finds a route that gives
 *     orders to anyone, and a fix starts by itself;
 *   - `deploy`: deploys by hand to production. The scans follow by themselves, and its
 *     site has no HSTS header and a session cookie without Secure;
 *   - `paused` and `capped`: an open critical finding whose fix may not start;
 *   - `evidence`: a past week with scans, a merged change, a deploy, a rollback, an allowed
 *     and a denied approval, and a scan and a deploy before that week. A second change was
 *     merged at a commit nothing checked;
 *   - `refound`: the second fix of a critical finding was merged and deployed at once, and
 *     the scan after that deploy still finds it. The Hub has yet to notice the merge;
 *   - `undeployed`: the first fix of one was merged a while ago, and no deploy followed;
 *   - `unscanned`: as before, merged over a day ago and deployed 23 hours after that. The
 *     last scan is from before the deploy;
 *   - `neverdeployed`: merged over a day ago and never deployed, with a scan from after that
 *     day;
 *   - `oldscan`: the same, but its last scan is from right after the merge;
 *   - `working`: as `unscanned`, but the site no longer gives its orders to anyone, so the
 *     next scan finds nothing;
 *   - `unconfirmed`: merged and deployed like these, but a scan of the version before the fix
 *     missed the finding, and the only scan since could not run the check, because the
 *     feature map is unreadable. No later scan can run it either;
 *   - `confirmable`: the same without that last scan and with a readable map, so the next scan
 *     confirms the fix.
 *
 * `self-running-next-security` (`product-owner.ts`) has two high findings its product owner
 * plans first, and the reports project (`operations-reports.ts`) findings in its report.
 *
 * No site is asked: {@link startSecurityStandIns} answers for every address. The job that
 * scans after a deploy belongs to the live Hub, so the preview runs it for `deploy` only.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { insertApprovalRequest, settleApprovalRequest } from '../approvals-store.js';
import { getDb, getStmts, currentDbHandle } from '../db.js';
import { saveDeploySettings } from '../deploy/deploy-settings-store.js';
import { buildNativePrUrl } from '../native-pr/url.js';
import { getActiveOrgId } from '../orgs.js';
import { ensureAddressLabel } from '../preview/production-domains-store.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { findProject } from '../project-model.js';
import {
  createDeployment,
  ensureDeploymentEnvironment,
  setEnvironmentCurrentRef,
  updateDeploymentStatus,
} from '../deploy/deployment-store.js';
import { createScanFindingsStore } from '../security-audit/scan-findings-store.js';
import { setLiveSiteTransport, type SiteAnswer } from '../security-audit/live-site/transport.js';
import type { ScanCategory, ScanFindingInput } from '../security-audit/scan-types.js';
import {
  createSecurityChecks,
  readSecurityCheckState,
  saveSecurityCheckState,
} from '../security-checks.js';
import {
  findingCard,
  listFindingWork,
  noteSecurityScan,
  patchFindingWork,
} from '../security-findings.js';
import type { BroadcastFn, Project } from '../types.js';
import {
  DEFAULT_REPORT_SCHEDULE,
  lastReportBoundary,
} from '../../shared/utils/operationsReport.js';
import { billingAnswer } from './billing-baseline.js';
import { outreachAnswer, startOutreachChecks } from './outreach.js';
import { seedDeploys } from './operations-reports.js';

export type SeedSecurity =
  | 'critical'
  | 'deploy'
  | 'paused'
  | 'capped'
  | 'evidence'
  | 'refound'
  | 'undeployed'
  | 'unscanned'
  | 'neverdeployed'
  | 'oldscan'
  | 'working'
  | 'unconfirmed'
  | 'confirmable';

export const SECURITY_PROJECTS: Record<SeedSecurity, string> = {
  critical: 'self-running-security-critical',
  deploy: 'self-running-security-deploy',
  paused: 'self-running-security-paused',
  capped: 'self-running-security-capped',
  evidence: 'self-running-evidence',
  refound: 'self-running-security-refound',
  undeployed: 'self-running-security-undeployed',
  unscanned: 'self-running-security-unscanned',
  neverdeployed: 'self-running-security-never-deployed',
  oldscan: 'self-running-security-old-scan',
  working: 'self-running-security-working',
  unconfirmed: 'self-running-security-unconfirmed',
  confirmable: 'self-running-security-confirmable',
};

const MERGED_FIXES = [
  ...(['refound', 'undeployed', 'unscanned', 'neverdeployed', 'oldscan'] as const),
  ...(['working', 'unconfirmed', 'confirmable'] as const),
];
type MergedFix = (typeof MERGED_FIXES)[number];
const isMergedFix = (kind: SeedSecurity): kind is MergedFix =>
  (MERGED_FIXES as readonly SeedSecurity[]).includes(kind);

/** Their feature map says that the orders need signing in. */
export const guardsOrders = (kind: SeedSecurity): boolean =>
  kind === 'critical' || isMergedFix(kind);

/** Those whose site asks for a sign-in by now. */
const REPAIRED: readonly SeedSecurity[] = ['working', 'unconfirmed', 'confirmable'];

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const MINUTE = 60_000;
const ORDERS = '/api/orders';

// The sites

const SAFE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy': "default-src 'self'; frame-ancestors 'self'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

function answer(url: string): SiteAnswer {
  const { protocol, hostname, pathname } = new URL(url);
  const headers: Record<string, string> = { ...SAFE_HEADERS };
  const page = (over: Partial<SiteAnswer>): SiteAnswer => ({
    ...{ status: 200, headers, cookies: [], body: '<h1>A small app</h1>' },
    ...over,
  });
  if (protocol === 'http:') {
    return page({ status: 308, headers: { location: `https://${hostname}${pathname}` } });
  }
  const of = (kind: SeedSecurity) => hostname.startsWith(`${SECURITY_PROJECTS[kind]}.`);
  const kinds = Object.keys(SECURITY_PROJECTS) as SeedSecurity[];
  const asked = pathname === ORDERS ? kinds.find((kind) => guardsOrders(kind) && of(kind)) : null;
  if (asked && REPAIRED.includes(asked)) return page({ status: 401, body: 'Sign in first' });
  if (asked) {
    headers['content-type'] = 'application/json';
    return page({ body: '[{"id":1041,"total":"18.50"}]' });
  }
  const cookies = of('deploy')
    ? ['sessionid=stand-in; Path=/; HttpOnly; SameSite=Lax']
    : ['sessionid=stand-in; Path=/; Secure; HttpOnly; SameSite=Lax'];
  if (of('deploy')) delete headers['strict-transport-security'];
  return pathname === '/' ? page({ cookies }) : page({ status: 404, body: 'Not found' });
}

/** At every start of the preview. */
export function startSecurityStandIns(broadcast: BroadcastFn): void {
  setLiveSiteTransport({
    get: async (url) => outreachAnswer(url) ?? billingAnswer(url) ?? answer(url),
    certificate: async () => ({ validTo: Date.now() + 60 * DAY, problem: null }),
  });
  const checks = createSecurityChecks({
    broadcast,
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
    projectsIn: () => {
      const project = findProject(SECURITY_PROJECTS.deploy);
      // Not before its seed stored when it was scanned last.
      return project && readSecurityCheckState(project.id) ? [project] : [];
    },
  });
  setInterval(() => void checks.tick(), 10_000).unref();
  startOutreachChecks(broadcast);
}

// Findings of earlier scans

interface SeededScan {
  at: number;
  trigger: 'schedule' | 'deploy';
  category: ScanCategory;
  findings: ScanFindingInput[];
  /** The rules it could not check. */
  skipped?: string[];
  /** The deployment it followed. */
  deploymentId?: string;
}

const SCANNERS: Partial<Record<ScanCategory, string>> = {
  ...{ code: 'opengrep', iac: 'trivy', secret: 'gitleaks', live_site: 'live-site' },
};

export const SQL_FINDING: ScanFindingInput = {
  ...{
    ruleId: 'sql-injection',
    severity: 'critical',
    title: 'SQL built from what a visitor typed',
  },
  description:
    'A query is put together from the search field. (CWE-89) Fix: Pass the value as a parameter of the query.',
  ...{ filePath: 'src/search.js', line: 18, fingerprint: 'search', controls: ['SOC2-CC6.1'] },
};
export const REDIRECT_FINDING: ScanFindingInput = {
  ...{ ruleId: 'open-redirect', severity: 'high', title: 'Redirect to any address' },
  description:
    'The next parameter is followed wherever it points. (CWE-601) Fix: Follow only paths of this site.',
  ...{ filePath: 'src/sign-in.js', line: 31, fingerprint: 'next', controls: ['SOC2-CC6.6'] },
};
export const PATH_FINDING: ScanFindingInput = {
  ...{
    ruleId: 'path-traversal',
    severity: 'high',
    title: 'A file name from the address is opened',
  },
  description:
    'Two dots in the name leave the folder. (CWE-22) Fix: Resolve the path and check that it is still in the folder.',
  ...{ filePath: 'src/files.js', line: 9, fingerprint: 'files', controls: ['SOC2-CC6.1'] },
};
const CONTAINER_FINDING: ScanFindingInput = {
  ...{ ruleId: 'DS002', severity: 'medium', title: 'The container runs as root' },
  description:
    'A break-in gets all rights in the container. Fix: Add a USER line to the Dockerfile.',
  ...{ filePath: 'Dockerfile', line: 1, fingerprint: 'user', controls: ['SOC2-CC6.1'] },
};
const COOKIE_FINDING: ScanFindingInput = {
  ...{ ruleId: 'nosniff-missing', severity: 'low', title: 'No X-Content-Type-Options header' },
  description:
    'A browser may guess the type of a file. Fix: Send "X-Content-Type-Options: nosniff".',
  ...{ resource: 'https://self-running-reports.example-apps.com/', fingerprint: 'site' },
  controls: ['SOC2-CC6.6'],
};

const ORDERS_FINDING: ScanFindingInput = {
  ...{
    ruleId: 'data-without-sign-in',
    severity: 'critical',
    title: `${ORDERS} answers without signing in`,
  },
  description:
    'The feature map says it needs signing in. Fix: Check the session before the route answers.',
  ...{ resource: ORDERS, fingerprint: ORDERS, controls: ['SOC2-CC6.1'] },
};

/** Scans as the Hub made them then, oldest first. */
export function seedScans(project: Project, scans: SeededScan[]): void {
  const store = createScanFindingsStore(getDb());
  for (const { at, trigger, category, findings, deploymentId, skipped } of scans) {
    const startedAt = at - 2 * MINUTE;
    const notEvaluated = skipped?.map((ruleId) => ({
      ...{ ruleId, reason: '.agent-hub/features.yaml could not be read' },
    }));
    store.recordRun({
      ...{ projectId: project.id, scanner: SCANNERS[category]!, category, ref: 'main' },
      ...{ startedAt, finishedAt: at, result: { findings, notEvaluated } },
    });
    noteSecurityScan(
      project,
      { id: randomUUID(), trigger, startedAt, categories: [category] },
      { now: at, deploymentId },
    );
  }
}

/** For the newest report: one high and one medium finding open, and a low one fixed. */
export function seedReportedFindings(projectId: string, week: number): void {
  const project = findProject(projectId)!;
  if (listFindingWork(projectId).length > 0) return;
  const scan = { trigger: 'schedule' as const };
  seedScans(project, [
    { ...scan, at: week - 3 * DAY, category: 'iac', findings: [CONTAINER_FINDING] },
    { ...scan, at: week - 2 * DAY, category: 'live_site', findings: [COOKIE_FINDING] },
    { ...scan, at: week + 2 * DAY, category: 'code', findings: [REDIRECT_FINDING] },
    { ...scan, at: week + 4 * DAY, category: 'live_site', findings: [] },
  ]);
}

// The projects

/** Before the repository is hosted. The map of `unconfirmed` cannot be read. */
export function commitFeatureMap(cwd: string, kind?: SeedSecurity): void {
  mkdirSync(path.join(cwd, '.agent-hub'), { recursive: true });
  writeFileSync(
    path.join(cwd, '.agent-hub', 'features.yaml'),
    [
      'version: 1',
      kind === 'unconfirmed' ? 'features: [' : 'features:',
      '  - id: orders',
      '    name: Orders',
      `    route: ${ORDERS}`,
      '    requiresSignIn: true',
      '    steps: [Sign in and open Orders]',
      '    proof: [The list shows the orders of the shop]',
      '',
    ].join('\n'),
  );
  const who = ['-c', 'user.name=Agent Hub Preview', '-c', 'user.email=preview@example.com'];
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('add', '.agent-hub/features.yaml');
  git(...who, 'commit', '-q', '-m', 'Say which routes need signing in');
}

const headOf = (project: Project): string =>
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd: project.cwd! }).toString().trim();

interface SeededMerge {
  number: number;
  title: string;
  branch: string;
  at: number;
  /** What was merged, as a commit of the branch. */
  head: string;
  /** The commit its Finalize run checked. */
  checked: string;
  /** The owner approved it as well. */
  approved?: boolean;
}

/** A merged pull request with one Finalize run, whose merge commit is the newest commit. */
function seedMergedChange(project: Project, change: SeededMerge): void {
  const { number, title, branch, at, head, checked } = change;
  const owner = automaticWorkOwner(project)!;
  const db = getDb();
  const runId = randomUUID();
  db.prepare(
    `INSERT INTO pull_requests (id, project_id, number, title, head_branch, base_branch, head_sha,
                                merged_head_sha, status, author, merged_sha, merged_by,
                                merge_method, created_at, updated_at, merged_at)
     VALUES (?, ?, ?, ?, ?, 'main', ?, ?, 'merged', ?, ?, ?, 'squash', ?, ?, ?)`,
  ).run(
    ...[randomUUID(), project.id, number, title, branch, head, head, owner, headOf(project), owner],
    ...[at - 3 * 60 * MINUTE, at, at],
  );
  db.prepare(
    `INSERT INTO finalize_runs (id, card_id, project_id, branch, head_sha, validated_head_sha,
                                idempotency_key, status, trigger_source, triggered_by_user_id,
                                author_name, author_email, reviewer_verdict, started_at, ended_at,
                                pr_url, qa_outcome)
     VALUES (?, 'fixture', ?, ?, ?, ?, ?, 'pushed', 'ui_button', ?, 'Dev', 'preview@example.com',
             'approved', ?, ?, ?, ?)`,
  ).run(
    ...[runId, project.id, branch, checked, checked, runId, owner],
    ...[at - 2 * 60 * MINUTE, at - 60 * MINUTE, buildNativePrUrl(project.id, number)],
    JSON.stringify({
      ...{ status: 'passed', mode: 'required', headSha: checked, testedHeadSha: checked },
      ...{ testedBaseSha: null, reasonCode: null, reason: null, planId: null, qaRunId: null },
    }),
  );
  ['Type check', 'Unit tests', 'Build'].forEach((name, i) =>
    db
      .prepare(
        `INSERT INTO finalize_run_steps (run_id, step_index, name, state, started_at, ended_at)
         VALUES (?, ?, ?, 'passed', ?, ?)`,
      )
      .run(runId, i, name, at - 90 * MINUTE, at - 80 * MINUTE),
  );
  db.prepare(
    `INSERT INTO finalize_review_rounds (id, run_id, project_id, round, verdict, created_at)
     VALUES (?, ?, ?, 1, 'approved', ?)`,
  ).run(randomUUID(), runId, project.id, at - 70 * MINUTE);
  if (!change.approved) return;
  db.prepare(
    `INSERT INTO pull_request_reviews (id, project_id, pr_number, reviewer, state, created_at)
     VALUES (?, ?, ?, ?, 'approved', ?)`,
  ).run(randomUUID(), project.id, number, owner, at - 30 * MINUTE);
}

function seedProductionDeployAt(project: Project, ref: string, at: number): string {
  const { id } = createDeployment({
    ...{ projectId: project.id, environment: 'production', ref, trigger: 'merge' },
  });
  updateDeploymentStatus(id, 'success', {});
  const sql = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  getDb()
    .prepare(
      `UPDATE deployments SET created_at = @from, started_at = @from, completed_at = @to,
              updated_at = @to WHERE id = @id`,
    )
    .run({ id, from: sql(at), to: sql(at + MINUTE) });
  ensureDeploymentEnvironment(project.id, 'production');
  setEnvironmentCurrentRef(project.id, 'production', ref, id);
  return id;
}

/**
 * A critical finding whose fix was merged. In one go: the look at fixes goes on meanwhile,
 * and must not find a half of it.
 */
function seedMergedFix(project: Project, kind: MergedFix, now: number): void {
  const recent = kind === 'refound' || kind === 'undeployed';
  const merged = now - (recent ? 40 * MINUTE : DAY + 2 * 60 * MINUTE);
  const scan = { category: 'live_site' as const, findings: [ORDERS_FINDING] };
  // A commit that is not in the repository, so its time says that it is older.
  seedProductionDeployAt(project, '5e1f0a2'.padEnd(40, '0'), merged - DAY);
  seedScans(project, [{ ...scan, at: merged - 5 * 60 * MINUTE, trigger: 'schedule' }]);
  const row = listFindingWork(project.id)[0]!;
  const card = findingCard(row)!;
  const agentId = project.agents.find((a) => a.role === 'dev')?.id;
  const sessionId = agentId ? randomUUID() : null;
  if (sessionId) {
    const { createSession } = getStmts();
    createSession.run(sessionId, agentId, card.title, 'claude-code', 'sonnet', 0, 0, 1);
  }
  const head = randomUUID().replace(/-/g, '').padEnd(40, '0');
  seedMergedChange(project, {
    ...{ number: 1, title: 'Ask for a sign-in before listing orders', branch: 'agent-hub/orders' },
    ...{ at: merged, head, checked: head },
  });
  const db = getDb();
  const done = db
    .prepare(`SELECT id FROM kanban_columns WHERE board_id = ? AND name = 'Done'`)
    .pluck()
    .get(card.board_id) as string;
  getStmts().moveKanbanCard.run(done, 0, card.id);
  db.prepare(
    `UPDATE kanban_cards SET session_id = ?, pr_url = ?, completed_at = datetime(?, 'unixepoch')
      WHERE id = ?`,
  ).run(sessionId, buildNativePrUrl(project.id, 1), Math.floor(merged / 1000), card.id);
  patchFindingWork(row, {
    ...{ fix_state: 'running', session_id: sessionId, attempts: kind === 'refound' ? 2 : 1 },
  });
  const deploymentId =
    kind === 'refound'
      ? seedProductionDeployAt(project, headOf(project), merged + 5000)
      : undefined;
  const missed = kind === 'unconfirmed' || kind === 'confirmable';
  seedScans(project, [
    {
      ...{ ...scan, at: merged + 10 * MINUTE, deploymentId },
      ...(missed && { findings: [] }),
      trigger: deploymentId ? 'deploy' : 'schedule',
    },
    ...(kind === 'neverdeployed'
      ? [{ ...scan, at: merged + DAY + 60 * MINUTE, trigger: 'schedule' as const }]
      : []),
  ]);
  if (kind === 'unscanned' || kind === 'working' || missed) {
    const at = merged + 23 * 60 * MINUTE;
    const live = seedProductionDeployAt(project, headOf(project), at);
    if (kind !== 'unconfirmed') return;
    const skipped = [ORDERS_FINDING.ruleId];
    seedScans(project, [
      {
        ...{ ...scan, findings: [], skipped, at: at + 10 * MINUTE },
        ...{ trigger: 'deploy', deploymentId: live },
      },
    ]);
  }
}

function seedAnswer(project: Project, target: string, allowed: boolean, at: number): void {
  const owner = automaticWorkOwner(project);
  const { id } = insertApprovalRequest({
    ...{ sessionId: '', userId: owner, agentId: '', projectId: project.id, profileId: null },
    ...{ action: 'deploy', target, domain: null, details: 'Made by the test data.' },
    ...{ requestedAt: at - 40 * MINUTE, expiresAt: at + DAY, askKind: 'production_deploy' },
    orgId: getActiveOrgId(),
  });
  settleApprovalRequest(
    id,
    allowed
      ? { status: 'allowed', resolution: 'allow_once', resolvedBy: owner }
      : { status: 'denied', resolution: 'deny', resolvedBy: owner },
    at,
  );
}

/** Once, after the project exists with its repository. */
export function seedSecurity(kind: SeedSecurity, now = Date.now()): void {
  const project = findProject(SECURITY_PROJECTS[kind])!;
  if (readSecurityCheckState(project.id)) return;
  ensureAddressLabel({ orgId: getActiveOrgId(), projectId: project.id });
  const scan = { trigger: 'schedule' as const };
  if (kind === 'deploy') {
    saveDeploySettings(
      project,
      {
        production: {
          ...{ approval: false, 'runs-on': 'host' },
          steps: [{ name: 'Publish the start page', run: 'echo published' }],
        },
      },
      null,
      automaticWorkOwner(project),
    );
    seedScans(project, [{ ...scan, at: now - 2 * DAY, category: 'code', findings: [] }]);
  }
  if (kind === 'paused' || kind === 'capped') {
    seedScans(project, [{ ...scan, at: now - DAY, category: 'code', findings: [SQL_FINDING] }]);
  }
  if (isMergedFix(kind)) seedMergedFix(project, kind, now);
  if (kind === 'evidence') {
    // The week before this one, Monday to Sunday.
    const week = lastReportBoundary({ ...DEFAULT_REPORT_SCHEDULE, hour: 0 }, now) - WEEK;
    seedScans(project, [
      { ...scan, at: week - 3 * DAY, category: 'code', findings: [REDIRECT_FINDING] },
      { ...scan, at: week + 9 * 60 * MINUTE, category: 'code', findings: [REDIRECT_FINDING] },
      { at: week + 4 * DAY, trigger: 'deploy', category: 'code', findings: [] },
    ]);
    const head = headOf(project);
    seedMergedChange(project, {
      ...{ number: 1, title: 'Reserve a table on the start page' },
      ...{ branch: 'agent-hub/reservations', at: week + DAY + 8 * 60 * MINUTE },
      ...{ head, checked: head, approved: true },
    });
    seedMergedChange(project, {
      ...{ number: 2, title: 'Show opening hours on the start page' },
      ...{ branch: 'agent-hub/opening-hours', at: week + 2 * DAY + 8 * 60 * MINUTE },
      ...{ head: '8d2c4b6'.padEnd(40, '0'), checked: '4f7a9e1'.padEnd(40, '0') },
    });
    seedDeploys(project.id, week);
    seedAnswer(project, 'the reservations page to production', true, week + DAY + 9 * 60 * MINUTE);
    seedAnswer(project, 'the gift cards page to production', false, week + 5 * DAY);
  }
  saveSecurityCheckState(project.id, { scannedAt: now, deploymentId: null });
}

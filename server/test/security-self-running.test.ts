/**
 * The security checks of a self-running project over the real stores and routes: when it
 * is scanned, what becomes of a finding, and what the evidence log of a week holds. The
 * scanners, the live site and the agent are stand-ins.
 */
import { randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiKey } from '../api-keys-store.js';
import {
  getApprovalRequest,
  insertApprovalRequest,
  settleApprovalRequest,
} from '../approvals-store.js';
import { sweepWaitingApprovals } from '../always-ask.js';
import config from '../config.js';
import { currentDbHandle, getDb, getStmts, openDbHandle } from '../db.js';
import { pinnedOrg, runInOrg } from '../org-context.js';
import { patchHealthCheck, startHealthCheck } from '../deploy/deploy-health-store.js';
import {
  createDeployment,
  ensureDeploymentEnvironment,
  getDeployment,
  setEnvironmentCurrentRef,
  updateDeploymentStatus,
} from '../deploy/deployment-store.js';
import { createMembership } from '../memberships-store.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { listNotifications } from '../notifications-store.js';
import { reportSections } from '../operations-report-registry.js';
import '../operations-report-content.js';
import { getActiveOrgId } from '../orgs.js';
import { productPlanProblems } from '../product-owner-plan.js';
import { gatherProductInputs } from '../product-owner-inputs.js';
import { cardsNobodyWorksOn } from '../product-inputs/signals.js';
import { registerAutomaticWorkCheck } from '../project-autonomy.js';
import { findProject } from '../project-model.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import {
  enabledSecurityCategories,
  runAllSecurityScans,
  tryWithSecurityScanLock,
  __resetSecurityScanLocks,
} from '../security-audit/run-all.js';
import { runScheduledSecurityScans } from '../security-audit/scheduled-scan.js';
import type { Scanner, ScanFindingInput } from '../security-audit/scan-types.js';
import { bareRepoPath } from '../native-pr/host.js';
import { FIX_LIVE_WAIT_MS, FIX_SCAN_RETRY_MS, MAX_FIX_SCANS } from '../security-fix-outcome.js';
import {
  createSecurityChecks,
  dueSecurityScan,
  saveSecurityCheckState,
} from '../security-checks.js';
import {
  FIX_IDLE_MS,
  MAX_FIX_ATTEMPTS,
  MAX_FIX_SESSIONS,
  createSecurityFixes,
  initSecurityFixApproval,
} from '../security-fixes.js';
import {
  hasOwnFix,
  listFindingWork,
  noteSecurityScan,
  onSecurityFindings,
  syncSecurityFindings,
} from '../security-findings.js';
import type { DeploymentRow, KanbanCardRow, KanbanEpicRow, Project, SessionRow } from '../types.js';
import { createUser } from '../users-store.js';
import { hubJobRefusal } from '../hub-jobs.js';
import type { EvidenceLogWire } from '../../shared/utils/securityEvidence.js';
import {
  insertInstance,
  patchInstance,
  setCurrentInstanceId,
} from '../preview/production-environment-store.js';
import { autonomy, PAUSED } from './autonomy.js';
import { createAgent, createProject, getRequest } from './helpers.js';

const DAY = 86_400_000;
const WEEK = 7 * DAY;

vi.mock('../per-user-cli-spawn.js', async (original) => ({
  ...(await original<typeof import('../per-user-cli-spawn.js')>()),
  assertEngineCredsOrThrow: vi.fn(),
}));

let request: supertest.Agent;
let ownerId: string;
let project: Project;
let found: ScanFindingInput[];
let now: number;
let restore: Array<() => void>;
const handleChat = vi.fn(async () => {});
const busy = new Set<string>();

const finding = (over: Partial<ScanFindingInput> = {}): ScanFindingInput => ({
  ...{ ruleId: 'sql-injection', severity: 'critical', title: 'SQL built from input' },
  description: 'A query is put together from what a visitor typed. Fix: Use parameters.',
  ...{ filePath: 'server/orders.ts', line: 12, fingerprint: 'orders', controls: ['SOC2-CC6.1'] },
  ...over,
});
/** Makes the next scans of a scanner fail. */
let broken = false;
/** Rules they cannot evaluate. */
let skipped: string[] = [];
const scanner = (category: Scanner['category'] = 'code'): Scanner => ({
  ...{ category, scanner: `stand-in-${category}` },
  run: async () => {
    if (broken) throw new Error('the site did not answer');
    return {
      findings: found,
      notEvaluated: skipped.map((ruleId) => ({ ruleId, reason: 'the feature map is unreadable' })),
    };
  },
});
const scan = (trigger: 'manual' | 'schedule' = 'manual', category: Scanner['category'] = 'code') =>
  runAllSecurityScans(
    {
      ...{ stmts: getStmts(), broadcast: () => {}, now: () => now, log: () => {} },
      ...{ scanners: [scanner(category)], isHosted: () => true },
      ...{ defaultBranch: async () => 'main', branchTip: async () => 'c0mm1t' },
      exportRepo: async () => ({ dir: '/nowhere', commit: 'c0mm1t', cleanup: async () => {} }),
    },
    { project, categories: [category], trigger },
  );

const deps = () => ({
  ...{ stmts: getStmts(), config, handleChat, broadcast: () => {} },
  findAgent: (id: string) => {
    const agent = project.agents.find((a) => a.id === id);
    return agent ? { agent, project } : null;
  },
  findProject: () => project,
  orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
  projectsIn: () => [project],
  isSessionBusy: (id: string) => busy.has(id),
  isSessionFinalizing: () => false,
  notify: (event: Record<string, unknown>) => handleBroadcastForNotifications(event, {}),
  ...{ projectViewers: () => [], now: () => now },
});
let fixes: ReturnType<typeof createSecurityFixes>;

const cards = (): KanbanCardRow[] =>
  getDb()
    .prepare(
      `SELECT c.* FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
        WHERE b.project_id = ? ORDER BY c.rowid`,
    )
    .all(project.id) as KanbanCardRow[];
const columnOf = (card: KanbanCardRow): string =>
  (getStmts().getKanbanColumn.get(card.column_id) as { name: string }).name;
const moveTo = (card: KanbanCardRow, name: string): void => {
  const column = getDb()
    .prepare('SELECT id FROM kanban_columns WHERE board_id = ? AND name = ?')
    .pluck()
    .get(card.board_id, name) as string;
  getStmts().moveKanbanCard.run(column, 0, card.id);
};
const work = () => listFindingWork(project.id);
const sessions = (): SessionRow[] =>
  getDb()
    .prepare('SELECT s.* FROM sessions s WHERE s.agent_id = ? ORDER BY s.rowid')
    .all(project.agents.find((a) => a.role === 'dev')!.id) as SessionRow[];
const notices = () =>
  listNotifications(ownerId, {}).items.filter((n) => n.projectId === project.id);
const listed = async (query = '') =>
  (await request.get(`/api/projects/${project.id}/security-audit/findings${query}`).expect(200))
    .body;
type Listed = { category: string; severity: string; status: string };
/** What each filter shows. The counts have to be the same under all, and match the rows. */
const page = async () => {
  const all = await listed();
  const shown: Record<string, string[]> = {};
  for (const status of ['open', 'fixed', 'dismissed']) {
    const body = await listed(`?status=${status}`);
    expect(body.countsByCategory).toEqual(all.countsByCategory);
    expect(body.findings).toEqual(all.findings.filter((f: Listed) => f.status === status));
    shown[status] = body.findings.map((f: { title: string }) => f.title);
  }
  for (const [category, counts] of Object.entries(all.countsByCategory)) {
    for (const [severity, count] of Object.entries(counts as Record<string, number>)) {
      const rows = all.findings.filter(
        (f: Listed) => f.category === category && f.severity === severity && f.status === 'open',
      );
      expect([category, severity, rows.length]).toEqual([category, severity, count]);
    }
  }
  return { ...shown, critical: all.countsByCategory.live_site.critical, findings: all.findings };
};

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

beforeEach(async () => {
  ownerId = createUser({
    username: `security-${randomUUID().slice(0, 8)}@example.com`,
    passwordHash: 'h',
  }).id;
  createMembership(ownerId, getActiveOrgId(), 'Admin');
  const { id } = await createProject({ name: 'Shop' });
  await createAgent({ projectId: id as string, role: 'dev' } as never);
  project = findProject(id as string)!;
  project.gitHost = 'agenthub';
  project.autonomy = autonomy({ ownerUserId: ownerId });
  found = [finding()];
  now = Date.now();
  busy.clear();
  broken = false;
  skipped = [];
  handleChat.mockReset().mockResolvedValue(undefined);
  __resetSecurityScanLocks();
  fixes = createSecurityFixes(deps());
  restore = [initSecurityFixApproval()];
});
afterEach(() => {
  for (const undo of restore) undo();
  delete project.autonomy;
  config.apiKey = null;
});

/** One that is not live. */
function deployment(at: number, status: DeploymentRow['status'], goesBackTo?: string) {
  const made = createDeployment({
    ...{ projectId: project.id, environment: 'production', ref: 'abc', trigger: 'push' },
    sourceDeploymentId: goesBackTo ?? null,
  });
  updateDeploymentStatus(made.id, status, {});
  const sql = new Date(at).toISOString().slice(0, 19).replace('T', ' ');
  getDb()
    .prepare('UPDATE deployments SET created_at = ?, completed_at = ? WHERE id = ?')
    .run(sql, sql, made.id);
  return getDeployment(made.id)!;
}

function deploy(
  at: number,
  state: 'checking' | 'verified' | 'unhealthy' = 'verified',
  goesBackTo?: string,
): string {
  const made = deployment(at, 'success', goesBackTo);
  const health = {
    ...{ url: 'https://shop.example.com/up', status: 200 },
    ...{ startTimeoutSeconds: 30, windowSeconds: 30 },
  };
  startHealthCheck({
    deployment: made,
    health,
    from: null,
    rangeLinks: null,
    deployLog: '',
    now: at,
  });
  if (state !== 'checking') patchHealthCheck(made.id, { state, finished: 1 });
  ensureDeploymentEnvironment(project.id, 'production');
  setEnvironmentCurrentRef(project.id, 'production', 'abc', made.id);
  return made.id;
}

describe('when it is scanned', () => {
  const checks = (run = vi.fn(async () => ({ findings: [] }))) => ({
    run,
    checks: createSecurityChecks({
      broadcast: () => {},
      orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
      projectsIn: () => [project],
      scan: {
        scanners: [{ category: 'live_site', scanner: 'live-site', run }],
        runDependencyScan: vi.fn(async () => {
          throw new Error('no network here');
        }) as never,
        ...{ isHosted: () => false, log: () => {} },
      },
      now: () => now,
    }),
  });

  it('weekly and after a verified production deploy, with every category and no setting', async () => {
    expect(project.securityScan).toBeUndefined();
    expect(enabledSecurityCategories(project)).toEqual([
      ...['dependency', 'secret', 'code', 'iac', 'cloud', 'live_site'],
    ]);
    const { checks: job, run } = checks();
    await job.tick();
    expect(run).toHaveBeenCalledTimes(1);
    now += DAY;
    await job.tick();
    expect(run).toHaveBeenCalledTimes(1);

    const id = deploy(now, 'checking');
    await job.tick();
    expect(run).toHaveBeenCalledTimes(1);
    patchHealthCheck(id, { state: 'verified', finished: 1 });
    await job.tick();
    await job.tick();
    expect(run).toHaveBeenCalledTimes(2);

    now += WEEK;
    await job.tick();
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('also while it is paused, and never because a deploy turned out unhealthy', async () => {
    project.autonomy = { ...PAUSED, ownerUserId: ownerId };
    const { checks: job, run } = checks();
    await job.tick();
    expect(run).toHaveBeenCalledTimes(1);
    deploy(now, 'unhealthy');
    expect(dueSecurityScan(project, now)).toBeNull();
  });

  it('not again while a scan runs, but after it', async () => {
    const { checks: job, run } = checks();
    let end = () => {};
    const other = tryWithSecurityScanLock(
      { projectId: project.id, trigger: 'manual' },
      ['code'],
      () => new Promise<void>((resolve) => (end = resolve)),
    )!;
    await job.tick();
    expect(run).not.toHaveBeenCalled();
    end();
    await other.done;
    await job.tick();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('keeps to a schedule a person set, and runs in the live Hub only', async () => {
    project.securityScan = { schedule: 'off' };
    expect(dueSecurityScan(project, now)).toBeNull();
    project.securityScan = { categories: { live_site: false } };
    expect(enabledSecurityCategories(project)).not.toContain('live_site');
    const second = { secondary: 'a second Hub', copiedData: () => false };
    expect(hubJobRefusal('security-checks', second)).toBeTruthy();
  });
});

describe('a finding', () => {
  it('is one card and one finding over several scans, and closes itself', async () => {
    found = [finding({ severity: 'high' }), finding({ severity: 'low', fingerprint: 'other' })];
    await scan();
    now += 1000;
    await scan();
    expect(cards().map((c) => [c.source_type, c.priority])).toEqual([['security_finding', 'high']]);
    expect((await listed()).findings).toHaveLength(2);

    found = [];
    now += 1000;
    await scan();
    expect(columnOf(cards()[0]!)).toBe('Done');
    expect(work().every((w) => w.status === 'fixed' && w.closed_at === now)).toBe(true);

    found = [finding({ severity: 'high' })];
    now += 60_000;
    await scan();
    expect(cards()).toHaveLength(1);
    expect(columnOf(cards()[0]!)).toBe('To Do');
    expect(work().find((w) => w.severity === 'high')).toMatchObject({
      ...{ status: 'open', opened_at: now },
    });
  });

  it('never puts the value of a secret anywhere', async () => {
    const secret = 'sk_live_51H8xUnmaskedValue';
    found = [finding({ ruleId: 'stripe-key', title: `Key ${secret}`, snippet: secret })];
    await scan('manual', 'secret');
    await fixes.tick();
    const everywhere = JSON.stringify([
      ...[cards(), work(), notices(), handleChat.mock.calls],
      getDb().prepare('SELECT data FROM evidence_events WHERE project_id = ?').all(project.id),
    ]);
    expect(everywhere).toContain('stripe-key');
    expect(everywhere).not.toContain(secret);
  });

  it('about the cloud or the certificate gets no fix session', async () => {
    found = [finding({ ruleId: 'tls-certificate-invalid', filePath: undefined })];
    await scan('manual', 'live_site');
    await fixes.tick();
    expect(handleChat).not.toHaveBeenCalled();
    expect((await listed()).findings[0].automaticFix.state).toBe('person');
    expect(cardsNobodyWorksOn(project.id)).toEqual([]);
  });
});

describe('a critical finding', () => {
  const runningEpic = (): string => {
    const boardId = (getStmts().getKanbanBoard.get(project.id) as { id: string }).id;
    const id = randomUUID();
    getDb()
      .prepare(
        `INSERT INTO kanban_epics (id, board_id, name, autonomous) VALUES (?, ?, 'Running', 1)`,
      )
      .run(id, boardId);
    return id;
  };

  it('starts one fix session on its card at once, also beside a running epic', async () => {
    await scan();
    const epicId = runningEpic();
    await fixes.tick();
    await fixes.tick();
    expect(handleChat).toHaveBeenCalledTimes(1);
    expect(cards()).toHaveLength(1);
    const [card] = cards();
    expect(columnOf(card!)).toBe('In Progress');
    expect(sessions()).toHaveLength(1);
    expect(sessions()[0]).toMatchObject({
      ...{ id: card!.session_id, finalize_automation: 'merge', owner_user_id: ownerId },
    });
    expect((getStmts().getKanbanEpic.get(epicId) as KanbanEpicRow).autonomous).toBe(1);
    expect(notices().map((n) => n.title)).toEqual(['Shop: a critical security finding']);
    expect((await listed()).findings[0].automaticFix).toMatchObject({
      ...{ state: 'running', sessionId: card!.session_id, cardId: card!.id },
    });
  });

  it('starts none while paused or at the cap, says why, and does once that is over', async () => {
    project.autonomy = { ...PAUSED, ownerUserId: ownerId };
    await scan();
    await fixes.tick();
    expect((await listed()).findings[0].automaticFix).toMatchObject({
      ...{ state: 'waiting', text: expect.stringContaining('the project is paused') },
    });
    // The owner hears of it all the same.
    expect(notices()).toHaveLength(1);

    project.autonomy = autonomy({ ownerUserId: ownerId });
    const open = registerAutomaticWorkCheck(
      'model_spend_cap_test',
      () => 'model_spend_cap',
      () => 'The daily model spend cap of $5.00 is reached.',
    );
    restore.push(open);
    await fixes.tick();
    expect((await listed()).findings[0].automaticFix.text).toContain('spend cap of $5.00');
    expect(handleChat).not.toHaveBeenCalled();
    open();
    await fixes.tick();
    expect(handleChat).toHaveBeenCalledTimes(1);
  });

  describe('on a supervised project', () => {
    const ask = async () => {
      project.autonomy = autonomy({ ownerUserId: ownerId, level: 'supervised' });
      await scan();
      await fixes.tick();
      expect(handleChat).not.toHaveBeenCalled();
      const approval = getApprovalRequest(work()[0]!.approval_id!)!;
      expect(approval).toMatchObject({ userId: ownerId, status: 'pending' });
      return approval.id;
    };

    it('starts once the owner allows it', async () => {
      const id = await ask();
      await fixes.tick();
      expect(work()[0]!.approval_id).toBe(id);
      settleApprovalRequest(id, { status: 'allowed', resolution: 'allow_once' });
      await sweepWaitingApprovals();
      await fixes.tick();
      expect(handleChat).toHaveBeenCalledTimes(1);
    });

    it('waits for the next epic when it is denied, and does not ask again', async () => {
      const id = await ask();
      settleApprovalRequest(id, { status: 'denied', resolution: 'deny', resolvedBy: ownerId });
      await sweepWaitingApprovals();
      await fixes.tick();
      expect(work()[0]).toMatchObject({ fix_state: 'next_epic', approval_id: id });
      expect(handleChat).not.toHaveBeenCalled();
      expect(cardsNobodyWorksOn(project.id)).toEqual([cards()[0]!.id]);
    });

    it('asks nobody any more once the level is self-running', async () => {
      const id = await ask();
      project.autonomy = autonomy({ ownerUserId: ownerId });
      await fixes.tick();
      expect(getApprovalRequest(id)!.status).toBe('cancelled');
      expect(handleChat).toHaveBeenCalledTimes(1);
    });
  });

  it('runs only so many fix sessions at a time', async () => {
    found = Array.from({ length: 5 }, (_, i) => finding({ fingerprint: `f${i}` }));
    await scan();
    await fixes.tick();
    await fixes.tick();
    expect(handleChat).toHaveBeenCalledTimes(MAX_FIX_SESSIONS);
  });

  it('is left to the next epic after so many sessions without a merge, and the owner told', async () => {
    await scan();
    const idleFor = async (ms: number) => {
      for (let passed = 0; passed <= ms; passed += 60_000) {
        now += 60_000;
        await fixes.tick();
      }
    };
    for (let i = 0; i < MAX_FIX_ATTEMPTS + 2; i++) await idleFor(FIX_IDLE_MS);
    expect(handleChat).toHaveBeenCalledTimes(MAX_FIX_ATTEMPTS);
    expect(work()[0]).toMatchObject({ fix_state: 'next_epic', session_id: null });
    expect(cards()[0]).toMatchObject({ session_id: null });
    expect(columnOf(cards()[0]!)).toBe('To Do');
    expect(notices()).toHaveLength(2);
    expect(cardsNobodyWorksOn(project.id)).toEqual([cards()[0]!.id]);
  });

  it('does not give up on a session that works', async () => {
    await scan();
    await fixes.tick();
    busy.add(cards()[0]!.session_id!);
    for (let i = 0; i < 100; i++) {
      now += 60_000;
      await fixes.tick();
    }
    expect(work()[0]).toMatchObject({ fix_state: 'running', attempts: 1 });
  });

  it('counts a merge that did not repair it as a try', async () => {
    await scan();
    await fixes.tick();
    moveTo(cards()[0]!, 'Done');
    now += 1000;
    await fixes.tick();
    expect(work()[0]!.fix_state).toBe('merged');
    await fixes.tick();
    expect(handleChat).toHaveBeenCalledTimes(1);
    now += 60_000;
    await scan();
    await fixes.tick();
    expect(work()[0]).toMatchObject({ fix_state: 'running', attempts: 2 });
  });

  describe('whose fix was merged', () => {
    const TICK = 30_000;
    const state = () => work()[0]!;
    const fixText = async () => (await listed()).findings[0].automaticFix.text as string;

    /** Merged between two looks: the card is done and the pull request says when. */
    function mergeFix(at: number, sha: string | null = null): void {
      const [card] = cards();
      const number =
        1 +
        (getDb()
          .prepare('SELECT COUNT(*) FROM pull_requests WHERE project_id = ?')
          .pluck()
          .get(project.id) as number);
      getDb()
        .prepare(
          `INSERT INTO pull_requests (id, project_id, number, title, head_branch, base_branch,
                                      head_sha, status, author, merged_sha, created_at, updated_at, merged_at)
           VALUES (?, ?, ?, 'Fix', 'fix', 'main', 'h', 'merged', ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), project.id, number, ownerId, sha, at, at, at);
      getDb()
        .prepare('UPDATE kanban_cards SET pr_url = ? WHERE id = ?')
        .run(`/projects/${project.id}/pulls/${number}`, card!.id);
      moveTo(card!, 'Done');
    }
    const startFix = async () => {
      found = [finding({ filePath: undefined, resource: '/api/orders' })];
      await scan('manual', 'live_site');
      await fixes.tick();
      expect(state()).toMatchObject({ fix_state: 'running' });
      now += 60_000;
    };
    const scanRuns = () =>
      getDb()
        .prepare('SELECT COUNT(*) FROM security_scan_runs WHERE project_id = ?')
        .pluck()
        .get(project.id) as number;
    const scanSite = () => scan('schedule', 'live_site');

    it('is open again after a deploy that began between the merge and the look', async () => {
      await startFix();
      const merged = now;
      mergeFix(merged);
      deploy(merged + 5000);
      now = merged + TICK;
      await fixes.tick();
      expect(state()).toMatchObject({ fix_state: 'merged', merged_at: merged });
      expect(await fixText()).toContain('The next scan shows');

      now += 60_000;
      await scanSite();
      await fixes.tick();
      expect(state()).toMatchObject({ fix_state: 'running', attempts: 2 });
      expect(notices().filter((n) => n.title.includes('still open'))).toHaveLength(1);

      now += 60_000;
      mergeFix(now);
      deploy(now + 5000);
      now += TICK;
      await fixes.tick();
      now += 60_000;
      await scanSite();
      await fixes.tick();
      await fixes.tick();
      expect(handleChat).toHaveBeenCalledTimes(MAX_FIX_ATTEMPTS);
      expect(state()).toMatchObject({ fix_state: 'next_epic', session_id: null });
      expect(await fixText()).toContain('A scan after the merge still finds this.');
      expect(cardsNobodyWorksOn(project.id)).toEqual([cards()[0]!.id]);
      expect(notices().filter((n) => n.title.includes('still open'))).toHaveLength(2);
      const inputs = await gatherProductInputs({ ...{ project, now, deps: deps() as never } });
      expect(inputs.find((i) => i.key === 'security_findings')!.text).toContain(
        'has to be in this epic',
      );
    });

    it('heals one whose merge was noted later than it was', async () => {
      await startFix();
      const merged = now;
      mergeFix(merged);
      deploy(merged + 5000);
      now += 60_000;
      await scanSite();
      getDb()
        .prepare(
          `UPDATE security_finding_work SET fix_state = 'merged', merged_at = ? WHERE project_id = ?`,
        )
        .run(merged + TICK, project.id);
      await fixes.tick();
      expect(state()).toMatchObject({ attempts: 2 });
    });

    it('waits while no deploy has it, and is left to the next epic after a day', async () => {
      await startFix();
      const merged = now;
      deploy(merged - 50_000);
      mergeFix(merged);
      now += TICK;
      await scanSite();
      await fixes.tick();
      await fixes.tick();
      expect(state()).toMatchObject({ fix_state: 'merged' });
      expect(columnOf(cards()[0]!)).toBe('Done');

      now = merged + FIX_LIVE_WAIT_MS;
      await scanSite();
      await fixes.tick();
      await fixes.tick();
      expect(state()).toMatchObject({ fix_state: 'next_epic', attempts: 1 });
      expect(await fixText()).toContain('runs a version without it');
      expect(cardsNobodyWorksOn(project.id)).toEqual([cards()[0]!.id]);
      expect(handleChat).toHaveBeenCalledTimes(1);
      expect(notices().filter((n) => n.title.includes('still open'))).toHaveLength(1);
    });

    it('closes once a scan no longer finds it', async () => {
      await startFix();
      mergeFix(now);
      deploy(now + 5000);
      now += TICK;
      await fixes.tick();
      found = [];
      now += 60_000;
      await scanSite();
      await fixes.tick();
      expect(state()).toMatchObject({ status: 'fixed', fix_state: null });
      expect(columnOf(cards()[0]!)).toBe('Done');
      expect(notices()).toHaveLength(1);
    });

    it('goes by the commit that is live, whenever it was deployed', async () => {
      const bare = bareRepoPath(project.id);
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', bare, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
          .toString()
          .trim();
      execFileSync('git', ['init', '-q', '--bare', bare]);
      const tree = execFileSync('git', ['-C', bare, 'mktree'], { input: '' }).toString().trim();
      const before = git('commit-tree', tree, '-m', 'before');
      const fix = git('commit-tree', tree, '-p', before, '-m', 'fix');
      const after = git('commit-tree', tree, '-p', fix, '-m', 'after');
      const at = (id: string, ref: string) =>
        getDb().prepare('UPDATE deployments SET ref = ? WHERE id = ?').run(ref, id);

      await startFix();
      mergeFix(now, fix);
      // A rollback after the merge brings back what was there before it.
      at(deploy(now + 5000), before);
      now += 60_000;
      await scanSite();
      await fixes.tick();
      await fixes.tick();
      expect(state()).toMatchObject({ fix_state: 'merged' });

      at(deploy(now + 5000), after);
      now += 60_000;
      await scanSite();
      await fixes.tick();
      expect(state()).toMatchObject({ fix_state: 'running', attempts: 2 });
    });

    describe('stands by what is live when it is decided', () => {
      const HOUR = 60 * 60_000;
      const told = () => notices().filter((n) => !n.title.endsWith('a critical security finding'));
      /** The scans Agent Hub makes by itself. */
      const job = () =>
        createSecurityChecks({
          ...{ broadcast: () => {}, projectsIn: () => [project], now: () => now },
          orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
          scan: {
            ...{ scanners: [scanner('live_site')], now: () => now, log: () => {} },
            ...{ isHosted: () => false, runDependencyScan: vi.fn() as never },
          },
        });
      /** Merged, with what was live before, and a scan of that after ten minutes. */
      const merge = async () => {
        await startFix();
        const before = deploy(now - 50_000);
        saveSecurityCheckState(project.id, { scannedAt: now + 2 * DAY, deploymentId: before });
        const merged = now;
        mergeFix(merged);
        now = merged + 10 * 60_000;
        await scanSite();
        await fixes.tick();
        expect(state()).toMatchObject({ fix_state: 'merged' });
        return { merged, before };
      };
      const rawStatus = () =>
        getDb()
          .prepare('SELECT status FROM security_scan_findings WHERE project_id = ?')
          .pluck()
          .get(project.id);
      const expectWaiting = () => {
        expect(state()).toMatchObject({ status: 'open', fix_state: 'merged', attempts: 1 });
        expect(columnOf(cards()[0]!)).toBe('Done');
        expect(cardsNobodyWorksOn(project.id)).toEqual([]);
        expect(handleChat).toHaveBeenCalledTimes(1);
      };

      it('is not called "not live" when it was deployed after the last scan', async () => {
        const { merged } = await merge();
        const id = deploy(merged + 23 * HOUR);
        now = merged + FIX_LIVE_WAIT_MS;
        await fixes.tick();
        now += 5 * HOUR;
        await fixes.tick();
        expectWaiting();
        expect(told()).toEqual([]);
        expect(await fixText()).toBe(
          'A fix was merged and is live, but no scan has confirmed yet that it worked. The next scan shows that.',
        );

        found = [];
        await job().tick();
        await fixes.tick();
        expect(state()).toMatchObject({ status: 'fixed', fix_state: null, fix_standing: null });
        const scans = getDb()
          .prepare(`SELECT data FROM evidence_events WHERE project_id = ? AND kind = 'scan'`)
          .pluck()
          .all(project.id) as string[];
        expect(JSON.parse(scans.at(-1)!).live).toMatchObject({ deploymentId: id });
      });

      it('is not repaired because a scan of the version before missed it', async () => {
        const { merged } = await merge();
        found = [];
        now += HOUR;
        await scanSite();
        await fixes.tick();
        expectWaiting();
        deploy(now + 5000);
        now += HOUR;
        await fixes.tick();
        expectWaiting();
        await scanSite();
        await fixes.tick();
        expect(state().status).toBe('fixed');
        expect(merged).toBeLessThan(now);
      });

      it('is not repaired by a scan of the fix that skipped its rule', async () => {
        const { merged } = await merge();
        found = [];
        now += HOUR;
        // The old version, which marks the finding as fixed.
        await scanSite();
        deploy(merged + 3 * HOUR);
        now = merged + 4 * HOUR;
        skipped = ['sql-injection'];
        await scanSite();
        await fixes.tick();
        // The scans say fixed, and that is kept. The finding is not, and the page says so.
        expect(rawStatus()).toBe('fixed');
        const before = await page();
        expect(before).toMatchObject({ open: ['SQL built from input'], fixed: [], critical: 1 });
        expect(before.findings[0].tracking).toMatchObject({
          ...{ state: 'fix_unverified', scanStatus: 'fixed', fixLive: true },
          scans: [
            { result: 'rule_skipped', hasFix: true, commit: 'abc' },
            { result: 'not_found', hasFix: false },
            { result: 'found', hasFix: false },
          ],
        });
        expectWaiting();

        now += FIX_SCAN_RETRY_MS;
        skipped = ['another-rule'];
        await fixes.tick();
        await job().tick();
        await fixes.tick();
        expect(state().status).toBe('fixed');
        const after = await page();
        expect(after).toMatchObject({ open: [], fixed: ['SQL built from input'], critical: 0 });
        expect(after.findings[0].tracking).toMatchObject({
          ...{ state: 'fixed', scanStatus: 'fixed', fixLive: null },
          scans: [{ result: 'not_found', hasFix: true }, {}, {}, {}],
        });
      });

      it('is open and counted while every scan of the fix fails, in every reader', async () => {
        const { merged } = await merge();
        found = [];
        now += HOUR;
        await scanSite();
        deploy(merged + 3 * HOUR);
        broken = true;
        for (let i = 0; i < MAX_FIX_SCANS; i++) {
          now += FIX_SCAN_RETRY_MS * 4;
          await scanSite();
          await fixes.tick();
          expect(rawStatus()).toBe('fixed');
          expect(await page()).toMatchObject({
            open: [expect.any(String)],
            fixed: [],
            critical: 1,
          });
        }
        const [listedNow] = (await page()).findings;
        expect(listedNow.tracking).toMatchObject({ state: 'fix_unverified', fixLive: true });
        expect(listedNow.tracking.scans[0]).toMatchObject({ result: 'failed', hasFix: true });
        expect(listedNow.automaticFix.state).toBe('unverified');

        const inputs = await gatherProductInputs({ ...{ project, now, deps: deps() as never } });
        expect(inputs.find((i) => i.key === 'security_findings')!.text).toContain(
          'not work for this epic',
        );
        const report = (await reportSections()
          .find((s) => s.key === 'security')!
          .read({ ...{ project, orgId: getActiveOrgId(), from: merged, to: now + 1, now } }))!;
        const figure = (key: string) => report.figures!.find((f) => f.key === key)!.value;
        expect([figure('open_critical'), figure('fixed')]).toEqual([1, 0]);
        expect(report.facts!.join()).toContain('no scan has confirmed: 1');
        // None of it was a failed try, and the log has no fix either.
        expectWaiting();
        const changes = getDb()
          .prepare(
            `SELECT data ->> 'change' FROM evidence_events WHERE project_id = ? AND kind = 'finding'`,
          )
          .pluck()
          .all(project.id);
        expect(changes).toEqual(['opened']);
      });

      it('keeps what each scan said when a later one finds it again', async () => {
        const { merged } = await merge();
        const again = found;
        const rescan = async (over: { finds?: boolean; skips?: boolean; fails?: boolean }) => {
          now += HOUR;
          found = over.finds ? again : [];
          skipped = over.skips ? ['sql-injection'] : [];
          broken = !!over.fails;
          await scanSite();
        };
        const results = async () =>
          (await page()).findings[0].tracking.scans.map((s: { result: string }) => s.result);
        await rescan({});
        await rescan({ fails: true });
        expect(await results()).toEqual(['failed', 'not_found', 'found']);
        await rescan({ finds: true });
        expect(await results()).toEqual(['found', 'failed', 'not_found', 'found']);
        deploy(merged + 4 * HOUR);
        now += HOUR;
        await rescan({ skips: true });
        await fixes.tick();
        expect(await results()).toEqual(['rule_skipped', 'found', 'failed', 'not_found', 'found']);
        expect((await page()).findings[0].tracking.state).toBe('fix_unverified');
      });

      it('takes a miss from before the last sighting for no proof', async () => {
        const { merged, before } = await merge();
        const again = found;
        deploy(merged + HOUR);
        now = merged + 2 * HOUR;
        found = [];
        // Scans of the version with the fix, the older one and that with the fix again.
        await scanSite();
        deploy(now + 5000, 'verified', before);
        now += HOUR;
        found = again;
        await scanSite();
        now += HOUR;
        found = [];
        await scanSite();
        deploy(now + 5000);
        now += HOUR;
        await fixes.tick();
        expect(rawStatus()).toBe('fixed');
        expectWaiting();
        expect(await page()).toMatchObject({ fixed: [], critical: 1 });
      });

      it('starts no other fix while no scan finds it, and can be dismissed', async () => {
        await merge();
        found = [];
        now += HOUR;
        await scanSite();
        const url = `/api/projects/${project.id}/security-audit/findings/${state().finding_id}`;
        const { body } = await request.post(`${url}/fix`).expect(409);
        expect(body.error).toContain('A scan has to confirm the fix first');
        expectWaiting();
        expect(hasOwnFix(project, state().finding_id)).toBe(true);
        await request.post(`${url}/dismiss`).send({}).expect(200);
        expect(await page()).toMatchObject({ open: [], fixed: [], critical: 0 });
        expect((await page()).findings[0].tracking.state).toBe('dismissed');
      });

      it('follows the scans alone while the option is off', async () => {
        await merge();
        found = [];
        now += HOUR;
        await scanSite();
        expect((await page()).critical).toBe(1);
        project.autonomy!.enabled = false;
        const off = await page();
        expect(off).toMatchObject({ open: [], critical: 0 });
        expect(off.findings[0]).not.toHaveProperty('tracking');
      });

      it('needs a scan from after the day also to say that it is gone', async () => {
        const { merged } = await merge();
        found = [];
        now += HOUR;
        await scanSite();
        now = merged + FIX_LIVE_WAIT_MS;
        await fixes.tick();
        expectWaiting();
        await job().tick();
        await fixes.tick();
        expect(state().status).toBe('fixed');
      });

      it('is unverified, not "not live", when no scan after the day gives an answer', async () => {
        const { merged } = await merge();
        now = merged + FIX_LIVE_WAIT_MS;
        broken = true;
        for (let i = 0; i < MAX_FIX_SCANS; i++) {
          await fixes.tick();
          expect(state().fix_standing).toBe('waiting');
          await job().tick();
          now += FIX_SCAN_RETRY_MS;
        }
        await fixes.tick();
        await fixes.tick();
        expectWaiting();
        expect(state()).toMatchObject({ fix_standing: 'unverified' });
        expect(state().fix_note).toContain('3 scans of the live site gave no answer');
        expect(state().fix_note).toContain('It was not deployed after the merge.');
        expect(told().map((n) => n.title)).toEqual([
          'Shop: a merged security fix could not be verified',
        ]);

        broken = false;
        await scanSite();
        await fixes.tick();
        expect(state()).toMatchObject({ fix_state: 'next_epic', attempts: 1 });
      });

      it('is unverified as well when it is not live and automatic scans are off', async () => {
        const { merged } = await merge();
        project.securityScan = { schedule: 'off' };
        now = merged + FIX_LIVE_WAIT_MS;
        await fixes.tick();
        expectWaiting();
        expect(state()).toMatchObject({ fix_standing: 'unverified' });
        expect(state().fix_note).toContain('automatic scans of the live site are off');
        delete project.securityScan;
      });

      it('leaves no finding open that is gone though the fix never went live', async () => {
        const { merged } = await merge();
        found = [];
        now = merged + FIX_LIVE_WAIT_MS;
        await scanSite();
        await fixes.tick();
        expect(state().status).toBe('fixed');
        expect(told()).toEqual([]);
      });

      it('needs a scan from after the day to say that it is not live, and asks for one', async () => {
        const { merged } = await merge();
        now = merged + FIX_LIVE_WAIT_MS + HOUR;
        await fixes.tick();
        expectWaiting();
        expect(await fixText()).not.toContain('without it');
        await job().tick();
        await fixes.tick();
        expect(state()).toMatchObject({ fix_state: 'next_epic', attempts: 1 });
        expect(await fixText()).toContain('It was not deployed after the merge.');
      });

      it('waits for the owner when its deploy does, and tells them once', async () => {
        const { merged } = await merge();
        const waits = deployment(merged + HOUR, 'awaiting_approval');
        await fixes.tick();
        expect(told()).toEqual([]);
        expect(await fixText()).toContain('waits for a person to allow it');
        now = merged + FIX_LIVE_WAIT_MS;
        await scanSite();
        await fixes.tick();
        now += HOUR;
        await fixes.tick();
        expectWaiting();
        expect(told().map((n) => n.title)).toEqual([
          'Shop: the deploy of a security fix waits for a person',
        ]);

        updateDeploymentStatus(waits.id, 'cancelled', {});
        await fixes.tick();
        expect(state()).toMatchObject({ fix_state: 'next_epic' });
        expect(state().fix_note).toContain('cancelled or not allowed');
      });

      it('waits while the project is paused, and says that this is why', async () => {
        const { merged } = await merge();
        project.autonomy = { ...PAUSED, ownerUserId: ownerId };
        now = merged + FIX_LIVE_WAIT_MS;
        await scanSite();
        await fixes.tick();
        await fixes.tick();
        expectWaiting();
        expect(told()).toHaveLength(1);
        expect(await fixText()).toContain('The project is paused');
      });

      it('says that its deploy failed', async () => {
        const { merged } = await merge();
        deployment(merged + HOUR, 'error');
        now = merged + FIX_LIVE_WAIT_MS;
        await scanSite();
        await fixes.tick();
        expect(state()).toMatchObject({ fix_state: 'next_epic', attempts: 1 });
        expect(state().fix_note).toContain('Its deploy failed.');
      });

      it('waits for a deploy of it that is under way, however late', async () => {
        const { merged } = await merge();
        now = merged + FIX_LIVE_WAIT_MS;
        deployment(now, 'running');
        await scanSite();
        await fixes.tick();
        expectWaiting();
        expect(told()).toEqual([]);
      });

      it('is not live any more once the health check switched it back', async () => {
        const { merged, before } = await merge();
        const live = deploy(merged + HOUR, 'checking');
        now = merged + 2 * HOUR;
        // It works, but nobody knows yet whether the version stays.
        found = [];
        await scanSite();
        await fixes.tick();
        expectWaiting();

        patchHealthCheck(live, { state: 'unhealthy', finished: 1 });
        await fixes.tick();
        expectWaiting();
        const back = deploy(now + 5000, 'verified', before);
        patchHealthCheck(live, { rollback_deployment_id: back, rollback_result: 'verified' });
        found = [finding({ filePath: undefined, resource: '/api/orders' })];
        now += HOUR;
        await scanSite();
        await fixes.tick();
        expectWaiting();

        now = merged + FIX_LIVE_WAIT_MS;
        await scanSite();
        await fixes.tick();
        expect(state()).toMatchObject({ fix_state: 'next_epic', attempts: 1 });
        expect(state().fix_note).toContain('failed its health check and was switched back');
      });

      it('is unverified after so many scans without an answer, and no try is counted', async () => {
        const { merged } = await merge();
        deploy(merged + HOUR);
        now = merged + 2 * HOUR;
        broken = true;
        for (let i = 0; i < MAX_FIX_SCANS; i++) {
          await fixes.tick();
          expectWaiting();
          expect(told()).toEqual([]);
          await job().tick();
          // Not again before the time for a retry.
          const made = scanRuns();
          await fixes.tick();
          await job().tick();
          expect(scanRuns()).toBe(made);
          now += FIX_SCAN_RETRY_MS;
        }
        await fixes.tick();
        await fixes.tick();
        const made = scanRuns();
        await job().tick();
        expect(scanRuns()).toBe(made);
        expectWaiting();
        expect((await listed()).findings[0].automaticFix).toMatchObject({
          ...{ state: 'unverified', text: expect.stringContaining('could not be verified') },
        });
        expect(told().map((n) => n.title)).toEqual([
          'Shop: a merged security fix could not be verified',
        ]);
        const inputs = await gatherProductInputs({ ...{ project, now, deps: deps() as never } });
        const input = inputs.find((i) => i.key === 'security_findings')!.text;
        expect(input).toContain('not work for this epic');
        expect(input).not.toContain('has to be in this epic');
        const content = (await reportSections()
          .find((s) => s.key === 'security')!
          .read({ ...{ project, orgId: getActiveOrgId(), from: merged, to: now + 1, now } }))!;
        expect(content.facts!.join()).toContain('no scan has confirmed: 1');
        expect(content.figures!.find((f) => f.key === 'fixed')!.value).toBe(0);

        // A scan that can tell still decides.
        broken = false;
        await scanSite();
        await fixes.tick();
        expect(state()).toMatchObject({ fix_state: 'running', attempts: 2, fix_standing: null });
      });

      it('is unverified when automatic scans are off', async () => {
        const { merged } = await merge();
        project.securityScan = { schedule: 'off' };
        deploy(merged + HOUR);
        now = merged + 2 * HOUR;
        await fixes.tick();
        expectWaiting();
        expect(await fixText()).toContain('automatic scans of the live site are off');
        delete project.securityScan;
      });

      it('is scanned after its deploy also when a scan was running then', async () => {
        const { merged } = await merge();
        let end = () => {};
        const other = tryWithSecurityScanLock(
          { projectId: project.id, trigger: 'manual' },
          ['code'],
          () => new Promise<void>((resolve) => (end = resolve)),
        )!;
        deploy(merged + HOUR);
        now = merged + HOUR + 60_000;
        found = [];
        const checks = job();
        await fixes.tick();
        await checks.tick();
        expectWaiting();
        end();
        await other.done;
        await checks.tick();
        await fixes.tick();
        expect(state().status).toBe('fixed');
      });

      it('takes nothing from a scan during which the version changed', async () => {
        const { merged } = await merge();
        found = [];
        now = merged + HOUR;
        await runAllSecurityScans(
          {
            ...{ stmts: getStmts(), broadcast: () => {}, now: () => now, log: () => {} },
            scanners: [
              {
                ...scanner('live_site'),
                run: async () => {
                  deploy(now);
                  return { findings: [] };
                },
              },
            ],
          },
          { project, categories: ['live_site'], trigger: 'manual' },
        );
        await fixes.tick();
        expectWaiting();
        now += 60_000;
        await scanSite();
        await fixes.tick();
        expect(state().status).toBe('fixed');
      });

      it('is live when a person started the app at a commit that has it', async () => {
        const { merged } = await merge();
        const id = randomUUID();
        const orgId = getActiveOrgId();
        insertInstance({
          ...{ id, orgId, projectId: project.id, slot: 'live', size: 'small', imageId: id },
          ...{ commitSha: 'abc', copyPlanOf: null, startedBy: ownerId, now: merged + HOUR },
        });
        patchInstance(id, { state: 'live', liveSince: merged + HOUR });
        setCurrentInstanceId(orgId, project.id, id);
        now = merged + FIX_LIVE_WAIT_MS + HOUR;
        await fixes.tick();
        expectWaiting();
        expect(await fixText()).toContain('is live');
      });
    });

    it('gets its card back as well when it is a high one an epic repaired', async () => {
      found = [finding({ severity: 'high', filePath: undefined, resource: '/api/orders' })];
      await scan('manual', 'live_site');
      now += 60_000;
      mergeFix(now);
      await fixes.tick();
      expect(columnOf(cards()[0]!)).toBe('Done');
      deploy(now + 5000);
      now += 60_000;
      await scanSite();
      await fixes.tick();
      expect(columnOf(cards()[0]!)).toBe('To Do');
      expect(cardsNobodyWorksOn(project.id)).toEqual([cards()[0]!.id]);
    });

    it('is open again after the weekly scan of the code', async () => {
      await scan();
      await fixes.tick();
      now += 60_000;
      mergeFix(now);
      now += TICK;
      await fixes.tick();
      expect(state()).toMatchObject({ fix_state: 'merged' });
      now += WEEK;
      await scan('schedule');
      await fixes.tick();
      expect(state()).toMatchObject({ fix_state: 'running', attempts: 2 });
    });
  });

  it('has one state per step, and is under Open until a scan confirms the fix', async () => {
    project.autonomy!.level = 'supervised';
    const seen = async () => {
      const [f] = (await page()).findings;
      return [f.tracking.state, f.tracking.scanStatus, f.status];
    };
    await scan();
    expect(await seen()).toEqual(['open', 'open', 'open']);
    project.autonomy!.level = 'self_running';
    await fixes.tick();
    expect(await seen()).toEqual(['fix_in_progress', 'open', 'open']);
    now += 60_000;
    moveTo(cards()[0]!, 'Done');
    getDb()
      .prepare(`UPDATE kanban_cards SET completed_at = datetime(?, 'unixepoch') WHERE id = ?`)
      .run(Math.floor(now / 1000), cards()[0]!.id);
    expect(await seen()).toEqual(['fix_unverified', 'open', 'open']);
    now += 60_000;
    // A scan of the repository reads the merged code, so it decides by itself.
    found = [];
    await scan();
    expect(await seen()).toEqual(['fixed', 'fixed', 'fixed']);
  });

  it('gets one session when a person presses Fix as well', async () => {
    await scan();
    await fixes.tick();
    const { body } = await request
      .post(`/api/projects/${project.id}/security-audit/findings/${work()[0]!.finding_id}/fix`)
      .expect(200);
    expect(body).toMatchObject({ reused: true, sessionId: cards()[0]!.session_id });
    expect(cards()).toHaveLength(1);
  });
});

it('a batch fix leaves a finding alone that has its own session', async () => {
  found = [finding(), finding({ severity: 'high', fingerprint: 'other' })];
  await scan();
  await fixes.tick();
  const [own, other] = ['critical', 'high'].map((s) => work().find((w) => w.severity === s)!);
  expect([hasOwnFix(project, own!.finding_id), hasOwnFix(project, other!.finding_id)]).toEqual([
    ...[true, false],
  ]);
});

describe('with several organizations', () => {
  it('follows up a scan of one that is not active with its own project and owner only', async () => {
    const other = {
      orgId: 'other-org',
      handle: openDbHandle(mkdtempSync(path.join(tmpdir(), 'security-org-'))),
    };
    const active = { orgId: getActiveOrgId(), handle: currentDbHandle() };
    // The same id in both, as an id can be.
    const theirs: Project = {
      ...structuredClone(project),
      name: 'Their shop',
      autonomy: autonomy({ ownerUserId: 'their-owner' }),
    };
    const notify = vi.fn(async (event: Record<string, unknown>) => ({
      settled: event.notifyUserIds as string[],
    }));
    const job = createSecurityFixes({
      ...deps(),
      orgs: () => [active, other].map((org) => ({ ...org, error: null })),
      projectsIn: (orgId) => [orgId === other.orgId ? theirs : project],
      notify,
    });
    restore.push(onSecurityFindings(() => void job.tick()));
    const ours = project;
    project = theirs;
    await runInOrg(other, () => scan());
    project = ours;
    await job.tick();

    expect(work()).toEqual([]);
    expect(cards()).toEqual([]);
    const [row] = runInOrg(other, work);
    expect(row).toMatchObject({ fix_state: 'waiting', session_id: null, notice: null });
    expect(runInOrg(other, cards)).toMatchObject([{ created_by: 'their-owner', session_id: null }]);
    expect(notify.mock.calls.map(([e]) => [e.title, e.notifyUserIds])).toEqual([
      ['Their shop: a critical security finding', ['their-owner']],
    ]);
    // No session runs in an organization that is not active.
    expect(handleChat).not.toHaveBeenCalled();

    await scan();
    await job.tick();
    expect(handleChat).toHaveBeenCalledTimes(1);
    expect(work()[0]).toMatchObject({ fix_state: 'running' });
    expect(sessions()[0]).toMatchObject({ owner_user_id: ownerId });
    expect(runInOrg(other, work)[0]).toMatchObject({ fix_state: 'waiting' });
  });

  it('runs the turn of a fix outside the organization it was started in', async () => {
    let pinned: unknown = 'not called';
    handleChat.mockImplementation(async () => void (pinned = pinnedOrg()));
    await scan();
    await fixes.tick();
    expect(pinned).toBeUndefined();
  });
});

describe('the next epic', () => {
  it('has the high findings before any feature, or is not taken', async () => {
    found = [finding({ severity: 'high' })];
    await scan();
    await fixes.tick();
    expect(handleChat).not.toHaveBeenCalled();
    const [card] = cards();
    const boardId = card!.board_id;
    const epicId = randomUUID();
    const phases = [randomUUID(), randomUUID()];
    const db = getDb();
    db.prepare('INSERT INTO kanban_epics (id, board_id, name) VALUES (?, ?, ?)').run(
      ...[epicId, boardId, 'Next'],
    );
    phases.forEach((id, i) =>
      db
        .prepare(
          'INSERT INTO kanban_phases (id, epic_id, board_id, name, position) VALUES (?, ?, ?, ?, ?)',
        )
        .run(id, epicId, boardId, `Phase ${i + 1}`, i),
    );
    const feature = randomUUID();
    db.prepare(
      `INSERT INTO kanban_cards (id, column_id, board_id, title, description, epic_id, phase_id)
       VALUES (?, ?, ?, 'Gift cards', 'Acceptance criteria: sells one', ?, ?)`,
    ).run(feature, card!.column_id, boardId, epicId, phases[0]);
    const problems = () =>
      productPlanProblems({
        ...{ projectId: project.id, epicId, leftOut: [], maxTickets: 10 },
        required: { signals: cardsNobodyWorksOn(project.id), setup: [] },
      }).join('\n');
    const put = (cardId: string, phase: string) =>
      db
        .prepare('UPDATE kanban_cards SET epic_id = ?, phase_id = ? WHERE id = ?')
        .run(epicId, phase, cardId);

    expect(problems()).toContain('The security card');
    put(card!.id, phases[0]!);
    expect(problems()).toContain('"Gift cards"');
    put(feature, phases[1]!);
    expect(problems()).not.toMatch(/security card|not in a later phase/);
  });

  it('is planned knowing what is open and for how long', async () => {
    found = [finding({ severity: 'high' }), finding({ severity: 'low', fingerprint: 'low' })];
    await scan();
    const inputs = await gatherProductInputs({
      ...{ project, now: now + 3 * DAY, deps: deps() as never },
    });
    const text = inputs.find((i) => i.key === 'security_findings')!.text;
    expect(text).toContain('high, Code, open for 3 days');
    expect(text).toContain(cards()[0]!.id);
    expect(inputs.find((i) => i.key === 'production_signals')!.text).toContain('None');
  });
});

describe('the operations report', () => {
  it('lists what is open by severity and age, and what was fixed', async () => {
    const start = now;
    found = [finding({ severity: 'high' }), finding({ severity: 'medium', fingerprint: 'm' })];
    await scan();
    found = [finding({ severity: 'high' })];
    now += 2 * DAY;
    await scan();
    const section = reportSections().find((s) => s.key === 'security')!;
    const content = (await section.read({
      ...{ project, orgId: getActiveOrgId(), from: start, to: now + 1, now: now + DAY },
    }))!;
    expect(content.lists!.map((l) => [l.title, l.items.length, l.items[0]!.detail])).toEqual([
      ['Open: high', 1, 'Open for 3 days.'],
      ['Fixed', 1, 'Medium. It was open for 2 days.'],
    ]);
    expect(reportSections().map((s) => s.key)).toContain('product_owner');
  });
});

describe('the evidence log', () => {
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const url = (rest = '') => `/api/projects/${project.id}/evidence-log${rest}`;
  /** A whole week that is over. */
  const from = () => Math.floor(now / DAY) * DAY - 8 * DAY;
  const period = () => `?from=${day(from())}&to=${day(from() + WEEK)}`;
  const read = async (): Promise<EvidenceLogWire> =>
    (await request.get(url(period())).expect(200)).body;

  /** `checked` is the commit its Finalize run passed on, `started` the one it began with. */
  function merge(
    number: number,
    at: number,
    over: { by?: string; head?: string; checked?: string | null; started?: string } = {},
  ): void {
    const { by = ownerId, head = `head${number}` } = over;
    const { checked = head, started = checked ?? head } = over;
    const id = randomUUID();
    const db = getDb();
    db.prepare(
      `INSERT INTO pull_requests (id, project_id, number, title, head_branch, base_branch, head_sha,
                                  status, author, merged_sha, merged_by, created_at, updated_at, merged_at)
       VALUES (?, ?, ?, ?, 'work', 'main', ?, 'merged', ?, 'm3rg3d', ?, ?, ?, ?)`,
    ).run(
      ...[id, project.id, number, 'Sell gift cards to jo@customer.example', head],
      ...[ownerId, by, at - DAY, at, at],
    );
    const runId = randomUUID();
    db.prepare(
      `INSERT INTO finalize_runs (id, card_id, project_id, branch, head_sha, validated_head_sha,
                                  idempotency_key, status,
                                  trigger_source, triggered_by_user_id, author_name, author_email,
                                  reviewer_verdict, started_at, pr_url, qa_outcome)
       VALUES (?, 'c', ?, 'work', ?, ?, ?, 'passed', 'manual', ?, 'a', 'a@b', 'approved', ?, ?, ?)`,
    ).run(
      ...[runId, project.id, started, checked, runId, ownerId, at - 1000],
      `/projects/${project.id}/pulls/${number}`,
      JSON.stringify({
        status: 'passed',
        mode: 'required',
        headSha: checked ?? started,
        cases: [{}, {}],
      }),
    );
    db.prepare(
      `INSERT INTO finalize_run_steps (run_id, step_index, name, state) VALUES (?, 0, 'test', 'passed')`,
    ).run(runId);
    db.prepare(
      `INSERT INTO pull_request_reviews (id, project_id, pr_number, reviewer, state, created_at)
       VALUES (?, ?, ?, ?, 'approved', ?)`,
    ).run(randomUUID(), project.id, number, ownerId, at - 500);
  }

  async function aWeek(): Promise<void> {
    const real = now;
    const start = from();
    merge(1, start + DAY);
    merge(2, start - 1);
    merge(3, start + WEEK);
    deploy(start + 2 * DAY);
    deploy(start + WEEK + DAY);
    found = [];
    for (const at of [start + 3 * DAY, start + 5 * DAY, start - DAY]) {
      now = at;
      await scan('schedule');
    }
    now = real;
    project.autonomy!.level = 'supervised';
    found = [finding({ fingerprint: 'a' }), finding({ fingerprint: 'b' })];
    now = start + 6 * DAY;
    await scan();
    now = real;
    await fixes.tick();
    const [a, b] = work().map((w) => w.approval_id!);
    const answer = { resolvedBy: ownerId };
    settleApprovalRequest(
      a!,
      { status: 'allowed', resolution: 'allow_once', ...answer },
      start + 1,
    );
    settleApprovalRequest(
      b!,
      { status: 'denied', resolution: 'deny', ...answer },
      start + WEEK - 1,
    );
  }

  it('of a week has its scans, merges, deploys and approvals, each once, with who did it', async () => {
    await aWeek();
    const log = await read();
    const of = (kind: string) => log.entries.filter((e) => e.kind === kind);
    expect(of('scan')).toHaveLength(3);
    expect(of('deploy')).toHaveLength(1);
    expect(of('approval').map((e) => e.result)).toEqual(['Allowed', 'Denied']);
    expect(of('approval')[0]!.people).toContainEqual(
      expect.objectContaining({ role: 'Answered by', userId: ownerId }),
    );
    expect(of('change')).toHaveLength(1);
    const [change] = of('change');
    expect(change!.details).toEqual([
      'Review by the reviewer agent: approved',
      'Tests: 1 check passed',
      'QA: passed (2 cases)',
    ]);
    expect(change!.people.map((p) => [p.role, p.userId])).toEqual([
      ['Opened by', ownerId],
      ['Approved by', ownerId],
      ['Merged by', ownerId],
    ]);
    // A customer's address is no evidence.
    expect(change!.title).toBe('#1 Sell gift cards to [address]');
    expect(of('finding')[0]).toMatchObject({ result: 'Found', controls: ['SOC2-CC6.1'] });
    expect(new Set(log.entries.map((e) => e.id)).size).toBe(log.entries.length);
    expect([...log.entries].sort((a, b) => a.at.localeCompare(b.at))).toEqual(log.entries);
  });

  const changeOf = async () => (await read()).entries.find((e) => e.kind === 'change')!;

  it('has no checks for a merged commit when Finalize ran on an earlier one of the same pull request', async () => {
    const at = from() + DAY;
    merge(1, at, { head: 'second-commit', checked: 'first-commit' });
    const change = await changeOf();
    expect(change.result).toBe('Merged, no checks recorded');
    expect(change.details).toEqual([
      'Review, tests and QA: no Finalize run or checks are recorded for the merged commit second-commi',
      'Finalize ran on an earlier commit of this pull request, first-commit. That does not cover what was merged',
    ]);

    const section = reportSections().find((s) => s.key === 'security')!;
    const report = (await section.read({
      ...{ project, orgId: getActiveOrgId(), from: from(), to: from() + WEEK, now },
    }))!;
    expect(report.figures!.find((f) => f.key === 'unchecked_changes')!.value).toBe(1);
    expect(report.lists!.map((l) => l.title)).toContain('Merged, no checks recorded');
  });

  it('takes the commit a run passed on after its rebase, not the one it began with', async () => {
    merge(1, from() + DAY, { started: 'before-rebase' });
    expect((await changeOf()).details[0]).toBe('Review by the reviewer agent: approved');
    merge(2, from() + 2 * DAY, { started: 'head2', checked: 'after-rebase' });
    const [, second] = (await read()).entries.filter((e) => e.kind === 'change');
    expect(second!.result).toBe('Merged, no checks recorded');
  });

  it('takes the commit that was merged, where the pull request still names an older one', async () => {
    merge(1, from() + DAY);
    getDb()
      .prepare(`UPDATE pull_requests SET merged_head_sha = 'pushed-by-hand' WHERE project_id = ?`)
      .run(project.id);
    expect((await changeOf()).result).toBe('Merged, no checks recorded');
  });

  it.each(['before its phases', 'during its checks'])(
    'takes completed split runs over a full run cancelled %s',
    async (when) => {
      const at = from() + DAY;
      merge(1, at);
      const db = getDb();
      // The seeded run becomes the cancelled one, and newer than the two parts.
      db.prepare(
        `UPDATE finalize_runs SET status = 'cancelled', validated_head_sha = NULL,
                reviewer_verdict = NULL, qa_outcome = NULL WHERE project_id = ?`,
      ).run(project.id);
      const ofProject = '(SELECT id FROM finalize_runs WHERE project_id = ?)';
      db.prepare(
        when === 'before its phases'
          ? `DELETE FROM finalize_run_steps WHERE run_id IN ${ofProject}`
          : `UPDATE finalize_run_steps SET state = 'failed' WHERE run_id IN ${ofProject}`,
      ).run(project.id);
      const part = (mode: 'review' | 'checks', verdict: string | null, qa: string | null) => {
        const id = randomUUID();
        db.prepare(
          `INSERT INTO finalize_runs (id, card_id, project_id, branch, head_sha, validated_head_sha,
                                      idempotency_key, status, trigger_source, triggered_by_user_id,
                                      author_name, author_email, reviewer_verdict, started_at, mode, qa_outcome)
           VALUES (?, 'c', ?, 'work', 'head1', 'head1', ?, 'ready_to_push', 'ui_button', ?, 'a', 'a@b', ?, ?, ?, ?)`,
        ).run(id, project.id, id, ownerId, verdict, at - 2000, mode, qa);
        return id;
      };
      part('review', 'approved', null);
      const checks = part(
        'checks',
        null,
        JSON.stringify({ status: 'passed', mode: 'required', headSha: 'head1' }),
      );
      for (const i of [0, 1]) {
        db.prepare(
          `INSERT INTO finalize_run_steps (run_id, step_index, name, state) VALUES (?, ?, 't', 'passed')`,
        ).run(checks, i);
      }
      expect(await changeOf()).toMatchObject({
        result: 'Merged',
        details: ['Review by the reviewer agent: approved', 'Tests: 2 checks passed', 'QA: passed'],
      });
    },
  );

  it('does not credit a run that did not pass and went on to another commit', async () => {
    merge(1, from() + DAY, { checked: null });
    expect((await changeOf()).result).toBe('Merged');
    getDb()
      .prepare(
        `INSERT INTO finalize_review_rounds (id, run_id, project_id, round, verdict, created_at, head_sha)
         SELECT ?, id, project_id, 1, 'approved', 1, 'a-fix' FROM finalize_runs WHERE project_id = ?`,
      )
      .run(randomUUID(), project.id);
    expect((await changeOf()).result).toBe('Merged, no checks recorded');
  });

  it('counts the scanner runs of a scan only, not those of another beside it', async () => {
    found = [];
    now = from() + DAY;
    await scan('schedule');
    noteSecurityScan(
      project,
      { id: 'beside', trigger: 'manual', startedAt: now, categories: ['secret'] },
      { now },
    );
    now = Date.now();
    expect((await read()).entries.filter((e) => e.kind === 'scan')).toHaveLength(1);
  });

  it('exports what the page shows, as JSON and as CSV', async () => {
    await aWeek();
    const log = await read();
    const json = await request.get(url(`/export${period()}`)).expect(200);
    expect(json.body).toEqual(log);
    const csv = await request.get(url(`/export${period()}&format=csv`)).expect(200);
    expect(csv.headers['content-disposition']).toContain('.csv');
    expect(csv.text.trim().split('\r\n')).toHaveLength(log.entries.length + 1);
  });

  it('records who changed the option, and cannot be changed', async () => {
    await request.post(`/api/projects/${project.id}/autonomy/pause`).send({}).expect(200);
    await request
      .patch(`/api/projects/${project.id}`)
      .send({ autonomy: { level: 'supervised' } })
      .expect(200);
    const today = `?from=${day(Date.now())}&to=${day(Date.now() + DAY)}`;
    const { entries } = (await request.get(url(today)).expect(200)).body as EvidenceLogWire;
    expect(entries.filter((e) => e.kind === 'autonomy').map((e) => e.result)).toEqual([
      'Paused',
      'Level: Self-running to Supervised',
    ]);
    expect(() =>
      getDb().prepare(`UPDATE evidence_events SET at = 1 WHERE project_id = ?`).run(project.id),
    ).toThrow('never changed');
  });

  it('is kept for the time that is set, and starts empty for a project that reuses the id', async () => {
    await aWeek();
    expect((await read()).retentionDays).toBe(365);
    await request.put(url('/retention')).send({ retentionDays: 30 }).expect(400);
    await request.put(url('/retention')).send({ retentionDays: 730 }).expect(200);
    expect((await read()).retentionDays).toBe(730);
    deleteProjectScopedRows(getStmts(), { ...project, agents: [] });
    expect((await read()).entries).toEqual([]);
  });

  it('loses what a shorter time leaves out for good, in every source', async () => {
    const old = now - 500 * DAY;
    await request.put(url('/retention')).send({ retentionDays: 730 }).expect(200);
    // As if it had been two years from the start.
    getDb().prepare('UPDATE evidence_settings SET since = 0 WHERE project_id = ?').run(project.id);
    merge(7, old);
    deploy(old);
    settleApprovalRequest(
      insertApprovalRequest({
        ...{ sessionId: '', userId: ownerId, agentId: '', projectId: project.id, profileId: null },
        ...{ action: 'deploy', target: 'production', domain: null, details: '' },
        ...{ requestedAt: old - 1, expiresAt: old + DAY, orgId: getActiveOrgId() },
      }).id,
      { status: 'allowed', resolution: 'allow_once', resolvedBy: ownerId },
      old,
    );
    found = [finding()];
    const real = now;
    now = old;
    await scan('schedule');
    now = real;
    const kinds = async () => {
      const { entries } = (
        await request.get(url(`?from=${day(old)}&to=${day(old + DAY)}`)).expect(200)
      ).body as EvidenceLogWire;
      return entries.map((e) => e.kind).sort();
    };
    expect(await kinds()).toEqual(['approval', 'change', 'deploy', 'finding', 'scan']);
    await request.put(url('/retention')).send({ retentionDays: 365 }).expect(200);
    await request.put(url('/retention')).send({ retentionDays: 2555 }).expect(200);
    expect(await kinds()).toEqual([]);
  });

  it('is for an Admin in person, never for an agent', async () => {
    config.apiKey = 'global-key';
    await request.get(url(period())).set('x-api-key', 'global-key').expect(403);
    const member = createUser({ username: `m-${randomUUID()}@example.com`, passwordHash: 'h' }).id;
    createMembership(member, getActiveOrgId(), 'User');
    const { token } = createApiKey(member, 'test');
    await request
      .get(url(`/export${period()}`))
      .set('x-api-key', token)
      .expect(403);
  });

  it('refuses what is no period', async () => {
    await request.get(url()).expect(400);
    await request.get(url('?from=2026-12-28&to=2026-12-21')).expect(400);
    await request.get(url('?from=2020-01-01&to=2026-01-01')).expect(400);
  });
});

describe('a project created without the option', () => {
  beforeEach(() => {
    delete project.autonomy;
  });

  it('keeps its Security page: categories, settings and the one card per scan', async () => {
    found = [finding(), finding({ fingerprint: 'b' })];
    const { cardId } = await scan();
    expect(cards().map((c) => [c.id, c.source_type])).toEqual([[cardId, null]]);
    await fixes.tick();
    syncSecurityFindings(project);
    expect(handleChat).not.toHaveBeenCalled();
    for (const table of ['security_finding_work', 'evidence_events', 'security_check_state']) {
      const count = getDb().prepare(`SELECT COUNT(*) FROM ${table} WHERE project_id = ?`).pluck();
      expect(count.get(project.id)).toBe(0);
    }
    const page = await listed();
    expect(Object.keys(page.countsByCategory)).not.toContain('live_site');
    expect(page.findings.some((f: object) => 'automaticFix' in f)).toBe(false);
    const runs = await request.get(`/api/projects/${project.id}/security-audit/runs`).expect(200);
    expect(Object.keys(runs.body.categories)).toEqual([
      ...['dependency', 'secret', 'code', 'iac', 'cloud'],
    ]);
    expect(enabledSecurityCategories(project)).toEqual(['dependency', 'secret', 'code', 'iac']);
  });

  it('can neither be scanned for nor set to the live site, and has no evidence log', async () => {
    const base = `/api/projects/${project.id}`;
    await request
      .post(`${base}/security-audit/scan`)
      .send({ categories: ['live_site'] })
      .expect(400);
    await request
      .patch(base)
      .send({ securityScan: { categories: { live_site: true } } })
      .expect(400);
    await request.get(`${base}/evidence-log?from=2026-12-21&to=2026-12-28`).expect(404);
    await request.get(`${base}/evidence-log/export?from=2026-12-21&to=2026-12-28`).expect(404);
    expect(dueSecurityScan(project, now)).toBeNull();
  });

  it('is still scanned by the schedule it always had, which skips self-running ones', async () => {
    const runAll = vi.fn(async () => ({ dependency: null }) as never);
    const sweep = () =>
      runScheduledSecurityScans({
        ...{ stmts: getStmts(), broadcast: () => {}, getProjects: () => [project] },
        ...{ runAll, lastRunAt: new Map(), defaultSchedule: 'weekly' as const, log: () => {} },
      });
    expect(await sweep()).toBe(1);
    project.autonomy = autonomy({ ownerUserId: ownerId });
    expect(await sweep()).toBe(0);
  });
});

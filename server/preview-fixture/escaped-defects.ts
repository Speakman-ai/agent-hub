/**
 * The project "Seaside Shop", whose merged cards let defects through:
 *
 *   - "Take card payments" shipped in 2.0.0, and an error of that release is linked
 *     to it at high confidence. It had approved cases, so one more case is proposed
 *     on the card of the error;
 *   - "Show the basket total" was reverted, which is certain. It had approved cases too,
 *     but the card of the revert needs none, so the proposed case waits there;
 *   - "Remember the last search" was linked to a report, and a person removed that;
 *   - "Offer gift wrapping" shipped in a release that failed its health check and was
 *     rolled back automatically, so it is linked to the card of that check;
 *   - "Show the delivery time" was reverted, and the merge of the revert was recorded
 *     minutes after its commit. The proposed case is a draft on the card of the revert.
 *
 * And the project "Harbour Bakery", an app on the hosts of the Hub, where a person
 * rolled back the release with "Take cake orders".
 *
 * Linked as in production, from the reports of the defects. A preview links nothing
 * by itself.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  approveAcceptanceCases,
  editAcceptanceCases,
  markAcceptanceCasesNotNeeded,
} from '../card-acceptance-cases.js';
import { getDb, getStmts } from '../db.js';
import config from '../config.js';
import { parseDeployConfig } from '../deploy/deploy-config.js';
import { patchHealthCheck, startHealthCheck } from '../deploy/deploy-health-store.js';
import { createDeployHealthWatch } from '../deploy/deploy-health-watch.js';
import { runDeployment, triggerDeployment } from '../deploy/deploy-orchestrator.js';
import { saveDeploySettings } from '../deploy/deploy-settings-store.js';
import { buildDeployOrchestratorDeps } from '../deploy/deploy-trigger-hook.js';
import { prepareDeploymentCheckout } from '../deploy/deployment-checkout.js';
import {
  createDeployment,
  ensureDeploymentEnvironment,
  ensureDeploymentReleaseItem,
  getDeployment,
  listDeployments,
  setEnvironmentCurrentRef,
  updateDeploymentStatus,
} from '../deploy/deployment-store.js';
import { insertRelease } from '../preview/production-release-store.js';
import { autonomyForNewProject } from '../project-autonomy.js';
import { saveProjects } from '../project-model.js';
import {
  listEscapedDefects,
  removeEscapedDefect,
  startEscapedDefectLinks,
} from '../signals/escaped-defects.js';
import { reportDefect } from '../signals/escaped-defect-events.js';
import { fileSignalCard, type SignalEvidence } from '../signals/signal-cards.js';
import type { RouteDeps } from '../types.js';
import { signalSettings, type SignalSource } from '../../shared/utils/signals.js';
import { createCheckout } from './bulk/create-hub.js';
import type { HubRequest } from './seed.js';

export const ESCAPED_DEFECTS_PROJECT_ID = 'seaside-shop';
export const HOSTED_ROLLBACK_PROJECT_ID = 'harbour-bakery';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const FEATURES = `version: 1
features:
  - id: checkout
    name: Checkout
    route: /checkout
    steps: [Put something in the basket, Open the basket and press Pay]
    proof: [The receipt shows]
    paths: [src/checkout/**]
  - id: search
    name: Search
    route: /search
    steps: [Type a word in the search box]
    proof: [Matching articles show]
    paths: [src/search/**]
`;

const MERGED = {
  payments: { title: 'Take card payments', file: 'src/checkout/pay.ts', hoursAgo: 60 },
  total: { title: 'Show the basket total', file: 'src/checkout/total.ts', hoursAgo: 50 },
  search: { title: 'Remember the last search', file: 'src/search/history.ts', hoursAgo: 40 },
  opening: { title: 'Show the opening hours', file: 'src/pages/hours.ts', hoursAgo: 30 },
} as const;

interface SeedOptions {
  request: HubRequest;
  dataDir: string;
  deps: RouteDeps;
}
const user = { by: 'user', userId: null } as const;

/** A project with a repository, and what puts merged cards in it. */
async function createShop(
  { request, dataDir }: SeedOptions,
  { projectId, name, color }: { projectId: string; name: string; color: string },
) {
  const call = async <T>(method: 'GET' | 'POST', url: string, json?: unknown): Promise<T> => {
    const res = await request(method, url, json === undefined ? undefined : { json });
    if (res.status >= 300) {
      throw new Error(`Preview fixture: ${method} ${url} answered ${res.status}`);
    }
    return res.body as T;
  };

  const cwd = path.join(dataDir, 'fixture-checkouts', projectId);
  if (!existsSync(path.join(cwd, '.git'))) createCheckout(cwd, name);
  const now = Date.now();
  const git = (at: number, ...args: string[]) =>
    execFileSync('git', args, {
      ...{ cwd, encoding: 'utf8', stdio: 'pipe' },
      env: {
        ...process.env,
        ...{ GIT_AUTHOR_NAME: 'Agent Hub Preview', GIT_AUTHOR_EMAIL: 'preview@example.com' },
        ...{ GIT_COMMITTER_NAME: 'Agent Hub Preview', GIT_COMMITTER_EMAIL: 'preview@example.com' },
        ...{ GIT_AUTHOR_DATE: new Date(at).toISOString() },
        ...{ GIT_COMMITTER_DATE: new Date(at).toISOString() },
      },
    }).trim();
  const commit = (at: number, message: string, file: string, text: string): string => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text);
    git(at, 'add', '-A');
    git(at, 'commit', '-q', '-m', message);
    return git(at, 'rev-parse', 'HEAD');
  };
  commit(now - 70 * HOUR, 'Add the feature map', '.agent-hub/features.yaml', FEATURES);

  await call('POST', '/api/projects', {
    id: projectId,
    name,
    cwd,
    color,
  });
  const agentId = `${projectId}-dev`;
  await call('POST', '/api/agents', {
    ...{ id: agentId, projectId, name: 'Shop Dev', role: 'dev', engine: 'claude-code' },
  });
  const base = `/api/projects/${projectId}/board`;
  const { columns } = await call<{ columns: Array<{ id: string; name: string }> }>('GET', base);
  const done = columns.find((c) => c.name === 'Done')!.id;

  let number = 0;
  /** A card in Done and the commit of its pull request. `record` stores that it merged. */
  const landed = async (title: string, commitIt: (subject: string) => string) => {
    const { id: cardId } = await call<{ id: string }>('POST', `${base}/cards`, {
      ...{ title, columnId: done },
    });
    const pr = ++number;
    const sha = commitIt(`${title} (#${pr})`);
    const record = (at: number): void => {
      const prUrl = `/projects/${projectId}/pulls/${pr}`;
      const branch = `agent-hub/${agentId}/session-0000000${pr}`;
      const sessionId = randomUUID();
      getStmts().createSession.run(sessionId, agentId, title, 'claude-code', 'sonnet', 0, 0, 1);
      const db = getDb();
      db.prepare('UPDATE kanban_cards SET pr_url = ? WHERE id = ?').run(prUrl, cardId);
      db.prepare(
        `INSERT INTO pull_requests (id, project_id, number, title, head_branch, base_branch,
           head_sha, status, author, merged_sha, merge_method, created_at, updated_at, merged_at)
         VALUES (?, ?, ?, ?, ?, 'main', ?, 'merged', 'preview', ?, 'squash', ?, ?, ?)`,
      ).run(randomUUID(), projectId, pr, title, branch, sha, sha, at - HOUR, at, at);
      const runId = randomUUID();
      db.prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
           idempotency_key, status, trigger_source, triggered_by_user_id, author_name, author_email,
           started_at, ended_at, pr_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pushed', 'user', 'preview', 'Preview', 'preview@example.com',
           ?, ?, ?)`,
      ).run(runId, cardId, sessionId, projectId, branch, sha, runId, at - HOUR, at, prUrl);
    };
    return { cardId, sha, record };
  };
  /** A card whose pull request merged, with the Finalize run that did it. */
  const merged = async (title: string, at: number, commitIt: (subject: string) => string) => {
    const change = await landed(title, commitIt);
    change.record(at);
    return change;
  };
  const add = (change: { title: string; file: string; hoursAgo: number }) => {
    const at = now - change.hoursAgo * HOUR;
    return merged(change.title, at, (subject) =>
      commit(at, subject, change.file, `// ${change.title}\n`),
    );
  };
  const revert = (at: number, sha: string, subject: string): string => {
    git(at, 'revert', '--no-commit', sha);
    git(at, 'commit', '-q', '-m', `${subject}\n\nThis reverts commit ${sha}.`);
    return git(at, 'rev-parse', 'HEAD');
  };
  const approve = (cardId: string, title: string, steps: string, expected: string): void => {
    const target = { projectId, cardId };
    const cases = [{ title, steps, expected, featureId: 'checkout' }];
    editAcceptanceCases({}, target, { cases });
    approveAcceptanceCases({}, target, { approver: user });
  };
  return { projectId, now, git, landed, merged, add, revert, approve };
}
type Shop = Awaited<ReturnType<typeof createShop>>;

/** Returns false when an earlier boot added the project. */
export async function seedFixtureEscapedDefects(
  opts: SeedOptions & { projectId?: string; hostedProjectId?: string },
): Promise<boolean> {
  const { deps, projectId = ESCAPED_DEFECTS_PROJECT_ID } = opts;
  await seedHostedRollback(opts, opts.hostedProjectId ?? HOSTED_ROLLBACK_PROJECT_ID);
  if (deps.findProject(projectId)) return false;
  const shop = await createShop(opts, { projectId, name: 'Seaside Shop', color: '#0ea5e9' });
  const { now, git, merged, add, approve } = shop;
  const payments = await add(MERGED.payments);
  const total = await add(MERGED.total);
  await add(MERGED.search);
  await add(MERGED.opening);

  approve(
    payments.cardId,
    'Paying by card shows a receipt',
    'Open the basket.\nPay by card.',
    'The receipt shows.',
  );
  approve(
    total.cardId,
    'The basket shows its total',
    'Put two articles in the basket.',
    'The total is the sum of both.',
  );

  const release = createDeployment({
    ...{ projectId, environment: 'production', ref: git(now, 'rev-parse', 'HEAD') },
    meta: { releaseVersion: '2.0.0' },
  });
  updateDeploymentStatus(release.id, 'success');
  const deployedAt = new Date(now - 28 * HOUR).toISOString().slice(0, 19).replace('T', ' ');
  getDb()
    .prepare('UPDATE deployments SET created_at = @at, completed_at = @at WHERE id = @id')
    .run({ at: deployedAt, id: release.id });
  for (const { cardId } of [payments, total]) {
    ensureDeploymentReleaseItem({ deploymentId: release.id, cardId });
  }

  const project = deps.findProject(projectId)!;
  const cards = { fileCards: true, autoCreateSessions: false, buildLevel: 'manual' as const };
  const settings = signalSettings(null);
  project.signals = {
    ...settings,
    sources: { logIssues: cards, bugReports: cards, infraAlerts: cards },
  };
  const links = startEscapedDefectLinks(deps);
  try {
    const file = (source: SignalSource, title: string, evidence: SignalEvidence, at: number) =>
      fileSignalCard(
        { ...deps, handleChat: async () => {}, mayRun: () => true, now: () => at },
        { projectId, source, sourceId: title, title, evidence: { ...evidence, lastSeen: at } },
      );
    await file(
      'log_issue',
      'PaymentError: Card was charged twice',
      {
        whatHappened: 'PaymentError: Card was charged twice',
        ...{ environment: 'production', release: '2.0.0', path: 'src/checkout/pay.ts' },
        samples: ['ERROR Card was charged twice\n    at pay (src/checkout/pay.ts:41)'],
        reproSteps: ['Put something in the basket', 'Press Pay twice'],
      },
      now - 20 * HOUR,
    );
    await file(
      'bug_report',
      'The search box is empty after a restart',
      { whatHappened: 'My search is gone when I come back.', path: 'src/search/history.ts' },
      now - 10 * HOUR,
    );
    const reverted = now - 5 * HOUR;
    const revert = await merged('Take the basket total out again', reverted, (subject) =>
      shop.revert(reverted, total.sha, subject),
    );
    markAcceptanceCasesNotNeeded(
      {},
      { projectId, cardId: revert.cardId },
      { decider: user, reason: 'It only takes a change back.' },
    );
    await links.sweep();
    await seedLateRevert(shop, links);
    await seedAutomaticRollback(shop, deps);
  } finally {
    links.stop();
    await links.settled();
    project.signals = settings;
  }
  for (const link of listEscapedDefects({ projectId })) {
    if (link.cause.cardTitle !== MERGED.search.title) continue;
    removeEscapedDefect(deps, {
      ...{ projectId, cardId: link.cause.cardId, linkId: link.id, userId: null },
    });
  }
  return true;
}

/** The link is made from the commit of the revert, before the Hub records its merge. */
async function seedLateRevert(
  { projectId, now, add, landed, revert, approve }: Shop,
  links: ReturnType<typeof startEscapedDefectLinks>,
): Promise<void> {
  const delivery = await add({
    ...{ title: 'Show the delivery time', file: 'src/checkout/delivery.ts', hoursAgo: 4 },
  });
  approve(
    delivery.cardId,
    'The basket shows when the order arrives',
    'Put an article in the basket.',
    'The day of the delivery shows.',
  );
  const at = now - 3 * HOUR;
  const undo = await landed('Take the delivery time out again', (subject) =>
    revert(at, delivery.sha, subject),
  );
  await links.sweep();
  undo.record(at + 7 * MINUTE);
  reportDefect({ kind: 'merge', projectId });
  await links.settled();
}

/**
 * A verified release and one whose app answers 500, which the real health watch takes
 * back. Only a self-running project has health checks, so it is one meanwhile.
 */
async function seedAutomaticRollback(
  { projectId, now, git, add, approve }: Shop,
  deps: RouteDeps,
): Promise<void> {
  const { broadcast, findProject } = deps;
  const project = findProject(projectId)!;
  const before = git(now, 'rev-parse', 'HEAD');
  const wrapping = await add({
    ...{ title: 'Offer gift wrapping', file: 'src/checkout/gift.ts', hoursAgo: 2 },
  });
  approve(
    wrapping.cardId,
    'Gift wrapping can be added to an order',
    'Open the basket.\nTick Gift wrapping.',
    'The basket lists the gift wrapping.',
  );
  const deployConfig = parseDeployConfig(`
version: 1
environments:
  production:
    runs-on: host
    health: { url: 'https://shop.example.invalid/', start_timeout_seconds: 30, window_seconds: 30 }
    steps:
      - name: Publish the shop
        run: echo published
`);
  let clock = now - HOUR;
  let answer = 200;
  const orchestrator = buildDeployOrchestratorDeps({
    ...{ broadcast, config, findProject, prepareCheckout: prepareDeploymentCheckout },
    overrides: { now: () => clock },
  });
  const watch = createDeployHealthWatch({
    ...{ broadcast, findProject, orchestrator, prepareCheckout: prepareDeploymentCheckout },
    loadConfig: async () => deployConfig,
    pause: () => {},
    notify: async () => ({ settled: [] }),
    projectViewers: () => [],
    poll: async () => ({ status: answer, error: null }),
    now: () => clock,
  });
  const watchFor = async (seconds: number): Promise<void> => {
    for (let s = 0; s < seconds; s += 10) {
      clock += 10_000;
      await watch.tick();
    }
  };
  const deploy = async (ref: string) => {
    const checkout = await prepareDeploymentCheckout({ project, ref });
    return triggerDeployment(
      {
        ...{ projectId, environment: 'production', ref: checkout.resolvedRef },
        ...{ worktreePath: checkout.worktreePath, cleanupWorktreeOnTerminal: true },
        ...{ config: deployConfig, startedByPerson: true, triggeredBy: project.ownerUserId },
      },
      orchestrator,
    );
  };

  // Nothing is rolled back for a project without an owner.
  project.autonomy = autonomyForNewProject({ level: 'supervised' }, project.ownerUserId ?? null)!;
  try {
    await deploy(before);
    await watchFor(50);
    answer = 500;
    const failed = await deploy(wrapping.sha);
    ensureDeploymentReleaseItem({ deploymentId: failed.id, cardId: wrapping.cardId });
    await watchFor(30);
    const rollback = listDeployments(projectId).find((d) => d.trigger === 'auto_rollback');
    if (!rollback) throw new Error(`Preview fixture: ${projectId} rolled nothing back`);
    for (let i = 0; getDeployment(rollback.id)?.status !== 'success'; i++) {
      if (i > 300) throw new Error(`Preview fixture: the rollback of ${projectId} did not finish`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    answer = 200;
    await watchFor(60);
  } finally {
    delete project.autonomy;
  }
}

/**
 * An app the Hub hosts, whose last release a person took back. A preview hosts nothing,
 * so what the hosts would report is written directly. The rollback itself is started
 * and linked by the real code.
 */
async function seedHostedRollback(opts: SeedOptions, projectId: string): Promise<void> {
  const { deps } = opts;
  if (deps.findProject(projectId)) return;
  const shop = await createShop(opts, { projectId, name: 'Harbour Bakery', color: '#d97706' });
  const { now, git } = shop;
  const first = git(now, 'rev-parse', 'HEAD');
  const cakes = await shop.add({
    ...{ title: 'Take cake orders', file: 'src/checkout/cakes.ts', hoursAgo: 30 },
  });
  const project = deps.findProject(projectId)!;
  // Paused, so that nothing starts by itself.
  project.autonomy = {
    ...autonomyForNewProject({ level: 'supervised' }, project.ownerUserId ?? null)!,
    ...{ paused: true, pausedReason: 'Paused in the test data.' },
    pausedAt: new Date(now).toISOString(),
  };
  saveProjects();
  const preview = { compose: 'compose.yml', service: 'web', port: 3000, health: '/healthz' };
  saveDeploySettings(project, { production: { hosting: 'hub' } }, preview, null);
  const envConfig = parseDeployConfig(
    JSON.stringify({ version: 1, environments: { production: { hosting: 'hub' } }, preview }),
  ).environments.get('production')!;
  ensureDeploymentEnvironment(projectId, 'production');

  /** It has the visitors, and its host saw it healthy for the whole window. */
  const live = (deploymentId: string, at: number): void => {
    const deployment = updateDeploymentStatus(deploymentId, 'success')!;
    setEnvironmentCurrentRef(projectId, 'production', deployment.ref, deploymentId);
    const url = `https://${projectId}.example-apps.com/healthz`;
    startHealthCheck({
      ...{ deployment, from: null, rangeLinks: null, deployLog: '', now: at, wasHealthy: true },
      health: { url, status: 200, startTimeoutSeconds: 30, windowSeconds: 300 },
    });
    const settled = new Date(at + 5 * MINUTE).toISOString();
    patchHealthCheck(deploymentId, { state: 'verified', finished: 1, settled_at: settled });
  };
  const release = (ref: string, version: string, fromRef: string | null, hoursAgo: number) => {
    const at = now - hoursAgo * HOUR;
    const { id } = createDeployment({
      ...{ projectId, environment: 'production', ref, trigger: 'push' },
      meta: { releaseVersion: version },
    });
    insertRelease({
      ...{
        deploymentId: id,
        projectId,
        kind: 'deploy',
        watchedBy: 'host',
        finished: true,
        fromRef,
      },
    });
    live(id, at);
    getDb()
      .prepare('UPDATE deployments SET created_at = @at, completed_at = @at WHERE id = @id')
      .run({ at: new Date(at).toISOString().slice(0, 19).replace('T', ' '), id });
    return id;
  };
  const good = release(first, '1.0.0', null, 48);
  const bad = release(cakes.sha, '1.1.0', first, 26);
  ensureDeploymentReleaseItem({ deploymentId: bad, cardId: cakes.cardId });

  const links = startEscapedDefectLinks(deps);
  try {
    const { id } = createDeployment({
      ...{ projectId, environment: 'production', ref: first, status: 'pending' },
      ...{ trigger: 'rollback', sourceDeploymentId: good, triggeredBy: project.ownerUserId },
      meta: { releaseVersion: '1.0.0' },
    });
    insertRelease({
      ...{ deploymentId: id, projectId, kind: 'deploy', watchedBy: 'host', finished: true },
      fromRef: cakes.sha,
    });
    await runDeployment(
      id,
      { projectId, environment: 'production', ref: first, worktreePath: '', envConfig },
      { broadcast: deps.broadcast, findProject: deps.findProject },
    );
    live(id, now);
  } finally {
    links.stop();
    await links.settled();
  }
}

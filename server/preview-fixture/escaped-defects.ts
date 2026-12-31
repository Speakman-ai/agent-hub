/**
 * The project "Seaside Shop", whose merged cards let defects through:
 *
 *   - "Take card payments" shipped in 2.0.0, and an error of that release is linked
 *     to it at high confidence. It had approved cases, so one more case is proposed
 *     on the card of the error;
 *   - "Show the basket total" was reverted, which is certain. It had approved cases too,
 *     but the card of the revert needs none, so the proposed case waits there;
 *   - "Remember the last search" was linked to a report, and a person removed that.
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
import {
  createDeployment,
  ensureDeploymentReleaseItem,
  updateDeploymentStatus,
} from '../deploy/deployment-store.js';
import {
  listEscapedDefects,
  removeEscapedDefect,
  startEscapedDefectLinks,
} from '../signals/escaped-defects.js';
import { fileSignalCard, type SignalEvidence } from '../signals/signal-cards.js';
import type { RouteDeps } from '../types.js';
import { signalSettings, type SignalSource } from '../../shared/utils/signals.js';
import { createCheckout } from './bulk/create-hub.js';
import type { HubRequest } from './seed.js';

export const ESCAPED_DEFECTS_PROJECT_ID = 'seaside-shop';
const HOUR = 60 * 60_000;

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

/** Returns false when an earlier boot added the project. */
export async function seedFixtureEscapedDefects(opts: {
  request: HubRequest;
  dataDir: string;
  deps: RouteDeps;
  projectId?: string;
}): Promise<boolean> {
  const { request, deps, projectId = ESCAPED_DEFECTS_PROJECT_ID } = opts;
  if (deps.findProject(projectId)) return false;
  const call = async <T>(method: 'GET' | 'POST', url: string, json?: unknown): Promise<T> => {
    const res = await request(method, url, json === undefined ? undefined : { json });
    if (res.status >= 300) {
      throw new Error(`Preview fixture: ${method} ${url} answered ${res.status}`);
    }
    return res.body as T;
  };

  const cwd = path.join(opts.dataDir, 'fixture-checkouts', projectId);
  if (!existsSync(path.join(cwd, '.git'))) createCheckout(cwd, 'Seaside Shop');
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
    name: 'Seaside Shop',
    cwd,
    color: '#0ea5e9',
  });
  const agentId = `${projectId}-dev`;
  await call('POST', '/api/agents', {
    ...{ id: agentId, projectId, name: 'Shop Dev', role: 'dev', engine: 'claude-code' },
  });
  const base = `/api/projects/${projectId}/board`;
  const { columns } = await call<{ columns: Array<{ id: string; name: string }> }>('GET', base);
  const done = columns.find((c) => c.name === 'Done')!.id;

  let number = 0;
  /** A card in Done, with the pull request and the Finalize run that merged it. */
  const merged = async (title: string, at: number, commitIt: (subject: string) => string) => {
    const { id: cardId } = await call<{ id: string }>('POST', `${base}/cards`, {
      ...{ title, columnId: done },
    });
    const pr = ++number;
    const sha = commitIt(`${title} (#${pr})`);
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
    return { cardId, sha };
  };
  const add = (change: (typeof MERGED)[keyof typeof MERGED]) => {
    const at = now - change.hoursAgo * HOUR;
    return merged(change.title, at, (subject) =>
      commit(at, subject, change.file, `// ${change.title}\n`),
    );
  };
  const payments = await add(MERGED.payments);
  const total = await add(MERGED.total);
  await add(MERGED.search);
  await add(MERGED.opening);

  const user = { by: 'user', userId: null } as const;
  const paying = {
    ...{ title: 'Paying by card shows a receipt', steps: 'Open the basket.\nPay by card.' },
    ...{ expected: 'The receipt shows.', featureId: 'checkout' },
  };
  const adding = {
    ...{ title: 'The basket shows its total', steps: 'Put two articles in the basket.' },
    ...{ expected: 'The total is the sum of both.', featureId: 'checkout' },
  };
  for (const [{ cardId }, cases] of [
    [payments, [paying]],
    [total, [adding]],
  ] as const) {
    editAcceptanceCases({}, { projectId, cardId }, { cases: [...cases] });
    approveAcceptanceCases({}, { projectId, cardId }, { approver: user });
  }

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
    const revert = await merged('Take the basket total out again', reverted, (subject) => {
      git(reverted, 'revert', '--no-commit', total.sha);
      git(reverted, 'commit', '-q', '-m', `${subject}\n\nThis reverts commit ${total.sha}.`);
      return git(reverted, 'rev-parse', 'HEAD');
    });
    markAcceptanceCasesNotNeeded(
      {},
      { projectId, cardId: revert.cardId },
      { decider: user, reason: 'It only takes a change back.' },
    );
    await links.sweep();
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

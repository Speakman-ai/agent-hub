/**
 * When the two billing checks run, for each self-running project with a Stripe account in
 * every organization (`billing-site-checks` in `hub-jobs.ts`, not in a second Hub):
 *
 *   - the pricing page of the live site, once after every production deploy that proved
 *     healthy;
 *   - the checkout, webhook and paywall, once in the newest pull request or QA environment
 *     that is up, while it is up anyway for its own purpose.
 *
 * The second is a check of the Hub and no case of the QA agent, because it needs the secret
 * that events are signed with, which no agent gets.
 *
 * Each keeps its own record and at most one card. Neither rolls anything back or pauses work.
 */
import { getDb } from '../db.js';
import { getDeployment } from '../deploy/deployment-store.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import { servingVersion } from '../outreach-site-watch.js';
import { upstreamUrl } from '../preview/pr-environment-runner-runtime.js';
import { createPrEnvironmentStore } from '../preview/pr-environments.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import { liveSiteOrigins } from '../security-audit/live-site/scanner.js';
import { liveSiteTransport } from '../security-audit/live-site/transport.js';
import { sqlMs } from '../security-live-version.js';
import { syncCheckCard, type CheckCardKind } from '../site-check-card.js';
import { faultsNow, faultsSeen, undecidedNow, type SiteResult } from '../site-check-results.js';
import { createSiteChecks, whileSame, type SiteChecksDeps } from '../site-check-watch.js';
import { SiteVersionChanged } from '../site-visit.js';
import type { Project } from '../types.js';
import type { AppPlan, AppPlans } from '../../shared/utils/billingPlans.js';
import { billingTitle, billingWanted, builtBy } from './billing-baseline.js';
import {
  BILLING_CHECKS,
  readBillingCheck,
  saveBillingCheck,
  type BillingCheckKind,
  type BillingItemId,
} from './billing-check-store.js';
import {
  checkPricingPage,
  checkSandboxBilling,
  type SandboxAnswer,
  type SandboxPost,
} from './billing-site-check.js';
import { appCatalog, listAppliedPlanChanges } from './plan-catalog-store.js';
import { appPlans, liveInstance } from './plan-catalog.js';
import { sandboxWebhookSecret } from './stripe-app-env.js';
import { getStripeConnection } from './stripe-connection-store.js';

export const BILLING_CHECKS_CRON = '* * * * *';
export const BILLING_CARD_SOURCE = 'billing_check';

const CARDS: Record<BillingCheckKind, CheckCardKind> = {
  live: {
    source: BILLING_CARD_SOURCE,
    title: 'Billing check of the live site: the pricing page',
    labels: 'billing,live-site',
    author: 'Agent Hub billing',
    intro: (origin) =>
      `Agent Hub looked at ${origin} after a production deploy, as a visitor who is not signed in.`,
    titleOf: (item) => billingTitle(item as BillingItemId),
    what: 'check of the live site',
    after: 'deploy',
  },
  sandbox: {
    source: BILLING_CARD_SOURCE,
    title: 'Billing check in a test environment: checkout, webhook and paywall',
    labels: 'billing,sandbox',
    author: 'Agent Hub billing',
    intro: (version) =>
      `Agent Hub tried to become a paying customer in a test environment (${version}) with the Stripe sandbox. Production was not touched, and the change tested there may not be merged yet.`,
    titleOf: (item) => billingTitle(item as BillingItemId),
    what: 'check in a test environment',
    after: 'change',
  },
};

/** Keep what a look saw, and bring its card in line with it. */
export function recordBillingCheck(
  project: Project,
  kind: BillingCheckKind,
  seen: {
    id: string;
    /** For people, such as a short commit. */
    version: string;
    versionAt: number;
    /** What the card says was looked at. */
    place: string;
    result: SiteResult;
    now: number;
  },
): { cardChanged: boolean } {
  const db = getDb();
  const { id, version, versionAt, place, result, now } = seen;
  const checks: Record<string, BillingItemId> = BILLING_CHECKS[kind];
  return db
    .transaction(() => {
      const before = readBillingCheck(db, project.id, kind);
      const faults = faultsNow(checks, before?.faults ?? [], result);
      const card = syncCheckCard(CARDS[kind], project, before, {
        ...{ faults, origin: place, deploymentId: id, deployedAt: versionAt },
        decided: new Set(faultsSeen(checks, result).map((f) => f.code)),
      });
      saveBillingCheck(db, project.id, kind, {
        ...{ cardId: card.cardId, cardFaults: card.cardFaults, cardBody: card.cardBody },
        ...{ deploymentId: id, version, versionAt, checkedAt: now },
        faults: faults.map((fault) => ({
          ...fault,
          observed: result[fault.code]?.is === 'fault',
        })),
        unknown: undecidedNow(checks, before, result, id),
      });
      return {
        cardChanged:
          card.cardId !== (before?.cardId ?? null) ||
          card.cardFaults !== (before?.cardFaults ?? null),
      };
    })
    .immediate();
}

// The live site

/** The plans the version visitors get was given, else those an app gets now. */
function plansShown(key: ProjectKey): AppPlan[] {
  const instance = liveInstance(key);
  const given = instance && appCatalog(instance.id);
  return (JSON.parse(given || appPlans(key, 'live')) as AppPlans).plans;
}

// Test environments

export interface TestEnvironment {
  /** Another one for every start of an environment. */
  id: string;
  /** Short, for people. */
  version: string;
  /** Epoch ms when it was made, and with it its settings. */
  madeAt: number;
  /** `http://<host>:<port>` as the Hub reaches it. */
  url: string;
}

/** The environments of a project that are up, newest first. */
export function readyTestEnvironments(projectId: string): TestEnvironment[] {
  const db = getDb();
  const pulls = createPrEnvironmentStore(db)
    .listUnsettled()
    .flatMap((row): TestEnvironment[] =>
      row.project_id === projectId && row.status === 'ready' && row.url && !row.cleanup_pending
        ? [
            {
              ...{ id: `pr:${row.id}:${row.generation}`, url: row.url },
              version: `pull request ${row.pr_number}, commit ${row.head_sha.slice(0, 7)}`,
              madeAt: row.renewed_at ?? row.created_at,
            },
          ]
        : [],
    );
  const qa = createQaEnvironmentStore(db)
    .listOwed()
    .flatMap((env): TestEnvironment[] =>
      env.projectId === projectId && env.status === 'ready' && env.upstream
        ? [
            {
              ...{ id: `qa:${env.id}`, url: upstreamUrl(env.upstream) },
              version: `QA of commit ${env.headSha.slice(0, 7)}`,
              madeAt: env.launchedAt ?? env.createdAt,
            },
          ]
        : [],
    );
  return [...pulls, ...qa].sort((a, b) => b.madeAt - a.madeAt);
}

const SANDBOX_TIMEOUT_MS = 20_000;
const SANDBOX_MAX_BODY = 64 * 1024;

/** To the app of an environment of this Hub, whose address comes from the Hub's own rows. */
export async function postToEnvironment(
  url: string,
  body: string,
  signature: string,
): Promise<SandboxAnswer> {
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signature,
      'user-agent': 'Agent-Hub-Billing-Check',
    },
    body,
    signal: AbortSignal.timeout(SANDBOX_TIMEOUT_MS),
  });
  const reader = res.body?.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  while (reader && size <= SANDBOX_MAX_BODY) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.byteLength;
  }
  await reader?.cancel().catch(() => {});
  return {
    status: res.status,
    body: Buffer.concat(parts).subarray(0, SANDBOX_MAX_BODY).toString('utf8'),
    ...(size > SANDBOX_MAX_BODY && { cut: true as const }),
  };
}

/** What a checkout can be started for in the sandbox: a subscription with a price there. */
function sandboxPlan(key: ProjectKey): AppPlan | null {
  const { plans } = JSON.parse(appPlans(key, 'sandbox')) as AppPlans;
  return plans.find((p) => (p.billing === 'month' || p.billing === 'year') && p.priceId) ?? null;
}

/** An environment keeps what it was started with, so an older one says nothing of now. */
function hasCurrentSettings(key: ProjectKey, env: TestEnvironment): boolean {
  const connection = getStripeConnection(key, 'sandbox');
  return (
    !!connection &&
    connection.connectedAt <= env.madeAt &&
    listAppliedPlanChanges(key, env.madeAt, Number.MAX_SAFE_INTEGER).length === 0
  );
}

export interface BillingChecksDeps extends SiteChecksDeps {
  origins?: typeof liveSiteOrigins;
  environments?: (projectId: string) => TestEnvironment[];
  post?: typeof postToEnvironment;
}

export function createBillingSiteChecks(deps: BillingChecksDeps): { tick: () => Promise<void> } {
  const live = createSiteChecks(deps, {
    label: 'billing',
    serving: (project, orgId) => {
      if (!billingWanted({ orgId, projectId: project.id })) return null;
      const serving = servingVersion(project.id);
      return serving && { id: serving.deploymentId, key: serving.key };
    },
    last: (project) => readBillingCheck(getDb(), project.id, 'live'),
    async look({ project, orgId, id, same }) {
      const origin = (deps.origins ?? liveSiteOrigins)(project.id, orgId)[0];
      const deployment = getDeployment(id);
      if (!origin || !deployment) return null;
      const versionAt = sqlMs(deployment.created_at);
      const result = await checkPricingPage(
        {
          origin,
          plans: plansShown({ orgId, projectId: project.id }),
          built: builtBy(getDb(), project.id, versionAt),
        },
        { pauseMs: deps.pauseMs, transport: whileSame(liveSiteTransport(), same) },
      );
      const version = `commit ${deployment.ref.slice(0, 7)}`;
      return {
        result,
        record: (current, now) =>
          recordBillingCheck(current, 'live', {
            ...{ id, version, versionAt, place: origin, result, now },
          }),
      };
    },
  });

  const newest = (projectId: string): TestEnvironment | null =>
    (deps.environments ?? readyTestEnvironments)(projectId)[0] ?? null;
  const sandbox = createSiteChecks(deps, {
    label: 'billing sandbox',
    serving: (project, orgId) => {
      const key = { orgId, projectId: project.id };
      if (!sandboxWebhookSecret(key)) return null;
      const env = newest(project.id);
      if (!env || !hasCurrentSettings(key, env)) return null;
      const last = readBillingCheck(getDb(), project.id, 'sandbox');
      if (last && last.versionAt > env.madeAt) return null;
      return { id: env.id, key: env.id };
    },
    last: (project) => readBillingCheck(getDb(), project.id, 'sandbox'),
    async look({ project, orgId, id, same }) {
      const key = { orgId, projectId: project.id };
      const secret = sandboxWebhookSecret(key);
      const plan = sandboxPlan(key);
      const env = newest(project.id);
      if (!secret || env?.id !== id) return null;
      // Unfinished work is judged by nobody: all three have to be merged.
      const merged = builtBy(getDb(), project.id, env.madeAt);
      const items = new Set<BillingItemId>(Object.values(BILLING_CHECKS.sandbox));
      const send = whileSame({ get: deps.post ?? postToEnvironment }, same);
      const post: SandboxPost = (path, body, signature) =>
        send.get(new URL(path, env.url).href, body, signature);
      const result = await checkSandboxBilling(
        { secret, plan, built: [...items].every((item) => merged.has(item)) },
        { post, isGone: (err) => err instanceof SiteVersionChanged, pauseMs: deps.pauseMs },
      );
      return {
        result,
        record: (current, now) =>
          recordBillingCheck(current, 'sandbox', {
            ...{ id, version: env.version, versionAt: env.madeAt, place: env.version },
            ...{ result, now },
          }),
      };
    },
  });

  let running: Promise<void> | null = null;
  return {
    /** Joins a round that is still going. Never rejects. */
    tick() {
      running ??= Promise.all([live.tick(), sandbox.tick()])
        .then(() => {})
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}

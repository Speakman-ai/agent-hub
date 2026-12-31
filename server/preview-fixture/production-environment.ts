/**
 * A production app in every state, on projects that exist for other cases. The rows
 * are written directly: a preview is a second Hub, which has no production hosts and
 * runs no supervisor, so they stay as they are. Stop works on them; Start answers
 * that the hosts belong to the live Hub. Their web addresses are the same: domains can
 * be added and removed, and nothing looks at DNS.
 */
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { planProductionApp } from '../preview/production-app-plan.js';
import {
  addressLabels,
  insertDomain,
  listDomains,
  patchDomain,
  patchName,
  setEdgeState,
  unclaimNames,
  type ProductionDomain,
} from '../preview/production-domains-store.js';
import type { PublicEdge } from '../preview/production-edge-settings.js';
import {
  getCurrentInstanceId,
  insertInstance,
  patchInstance,
  savePlan,
  saveSkippedSteps,
  setCurrentInstanceId,
  type ProductionInstancePatch,
} from '../preview/production-environment-store.js';

const MINUTE = 60_000;
export const COMMIT = '4f1c2a9be0d35f7788aa1122334455667788990a';
const HOST = 'i-0123456789abcdef0';

export const PRODUCTION_SEEDS: Record<string, (now: number) => ProductionInstancePatch> = {
  // Its project is paused, which does not touch the live app.
  'self-running-paused': (now) => ({
    state: 'live',
    liveSince: now - 90 * MINUTE,
    hostInstanceId: HOST,
    address: '172.30.0.2',
    port: 3000,
  }),
  // Its next version waits for approval (`production-deploys.ts`).
  'self-running-deploy-waits': (now) => ({
    state: 'live',
    liveSince: now - 175 * MINUTE,
    hostInstanceId: HOST,
    address: '172.30.0.3',
    port: 3000,
  }),
  // The first version of a launch (`launch-runs.ts`).
  'self-running-launch-live': (now) => ({
    state: 'live',
    liveSince: now - 60 * MINUTE,
    hostInstanceId: HOST,
    address: '172.30.0.4',
    port: 3000,
  }),
  'self-running-active': () => ({ state: 'building' }),
  'self-running-supervised': () => ({
    state: 'starting',
    detail: 'Waiting for a production host to start.',
  }),
  'self-running-settings': () => ({
    state: 'unhealthy',
    reason: 'keeps_crashing',
    detail: 'Service "web" ended with exit code 1 and kept ending after 5 restarts.',
    hostInstanceId: HOST,
    restarts: 5,
    logs: '==> web\n2026-12-30T10:00:00Z starting\n2026-12-30T10:00:01Z Error: connect ECONNREFUSED db:5432\n',
  }),
  'self-running-off': (now) => ({
    state: 'stopped',
    archive: 'stored',
    stopRequestedAt: now - MINUTE,
    endedAt: now,
  }),
};

type SeedDomain = Pick<ProductionDomain, 'hostname' | 'state' | 'detail'>;

/** A custom domain in every state. Nothing looks them up: a preview has no edge. */
export const DOMAIN_SEEDS: Record<string, SeedDomain> = {
  'self-running-paused': { hostname: 'example.com', state: 'live', detail: null },
  'self-running-active': {
    ...{ hostname: 'shop.example.org', state: 'checking' },
    detail:
      'shop.example.org points at 198.51.100.4. Expected a CNAME record to self-running-active.example-apps.com, or an A record with 203.0.113.10.',
  },
  'self-running-supervised': {
    ...{ hostname: 'shop.example.net', state: 'issuing' },
    detail: 'DNS is right. The certificate usually takes a minute.',
  },
  'self-running-off': {
    ...{ hostname: 'old.example.org', state: 'moved_away' },
    detail:
      'It is not served any more. There is no record for old.example.org yet. Expected a CNAME record to self-running-off.example-apps.com, or an A record with 203.0.113.10.',
  },
};
/** Its agent asked for a domain, which waits for the Owner (`self-running.ts`). */
export const ASKS_FOR_DOMAIN = { projectId: 'self-running-settings', hostname: 'example.net' };

/** Projects whose first addresses, by number, other projects have. */
export const TAKEN_ADDRESSES: Record<string, number> = {
  // Its id and the first name with a hash.
  'self-running-address-taken': 2,
  // Every one, so it has none. The check that would give it one runs on the live Hub only.
  'self-running-no-address': Infinity,
};

/**
 * Give addresses to projects of `ownerOrgId`, which need not exist. Before the projects
 * in {@link TAKEN_ADDRESSES} are created, because that is when they get theirs.
 */
export function seedTakenAddresses(ownerOrgId: string, now = Date.now()): void {
  const take = getOrgsDb().prepare(
    `INSERT OR IGNORE INTO production_addresses (org_id, project_id, label, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  for (const [projectId, count] of Object.entries(TAKEN_ADDRESSES)) {
    const labels = addressLabels({ orgId: getActiveOrgId(), projectId });
    for (const label of labels.slice(0, count)) take.run(ownerOrgId, label, label, now);
  }
}

export function seedProductionDomain(projectId: string, now = Date.now()): void {
  const edge: PublicEdge = {
    appsBase: 'example-apps.com',
    ipv4: '203.0.113.10',
    ipv6: '2001:db8::a',
  };
  setEdgeState('public', JSON.stringify(edge));
  const seed = DOMAIN_SEEDS[projectId];
  const key = { orgId: getActiveOrgId(), projectId };
  if (!seed || listDomains(key).length) return;
  const { hostname, state, detail } = seed;
  const ok = state === 'live' || state === 'issuing';
  const bare = hostname === 'example.com';
  const id = insertDomain(
    key,
    [
      { hostname, redirects: false },
      ...(bare ? [{ hostname: `www.${hostname}`, redirects: true }] : []),
    ],
    now,
  );
  patchName(id, hostname, { ok, detail: ok ? null : detail });
  if (bare) patchName(id, `www.${hostname}`, { ok: true, detail: null });
  patchDomain(id, { state, detail, checkedAt: now, liveSince: state === 'live' ? now : null });
  if (state === 'moved_away') unclaimNames(id);
}

export function seedProductionEnvironment(projectId: string, now = Date.now()): void {
  const seed = PRODUCTION_SEEDS[projectId];
  const orgId = getActiveOrgId();
  if (!seed || getCurrentInstanceId(orgId, projectId)) return;
  const id = `fixture-${projectId}`;
  insertInstance({
    id,
    orgId,
    projectId,
    slot: 'live',
    size: 'small',
    commitSha: COMMIT,
    imageId: id,
    copyPlanOf: null,
    startedBy: null,
    now: now - 2 * 60 * MINUTE,
  });
  const image = (n: number, volumes: string[] = []) => ({
    image: `agent-hub-app/${id}:${n}`,
    volumes,
    hasHealthcheck: false,
  });
  savePlan(
    id,
    planProductionApp(
      { services: { web: {}, db: {} } },
      { size: 'small', service: 'web', port: 3000, health: '/', healthTimeoutMs: 5 * MINUTE },
      { web: image(0), db: image(1, ['/var/lib/postgresql/data']) },
    ),
    now,
  );
  saveSkippedSteps(id, ['Load example data']);
  patchInstance(id, seed(now), now);
  setCurrentInstanceId(orgId, projectId, id, now);
}
